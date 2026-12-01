import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MuseHistoryResponse } from "../../app/api/muse/history/route";
import type { MuseUIMessage } from "../../lib/muse/shared";

const inspectorSpy = vi.fn();

vi.mock("streamdown", () => ({
  Streamdown: ({ children }: { children: import("react").ReactNode }) =>
    createElement("div", null, children),
}));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: Record<string, unknown>) =>
    createElement("a", props, children as never),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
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
  useChat: ({ messages }: { messages: MuseUIMessage[] }) => ({
    messages,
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
vi.mock("../cinema-overlay-context", () => ({
  useCinemaOverlay: () => ({
    openMediaSheet: vi.fn(),
    refreshActivity: vi.fn(),
    showToast: vi.fn(),
  }),
}));
vi.mock("./muse-approval-deck", () => ({
  LegacyConfirmationBadge: () => null,
  MuseApprovalDeck: () => createElement("div", { "data-testid": "approval" }, "approval-card"),
}));
vi.mock("./muse-companion-inspector", () => ({
  MuseCompanionInspector: (props: Record<string, unknown>) => {
    inspectorSpy(props);
    return null;
  },
}));

import { MuseChatClient, MuseMessageBubble } from "./muse-chat-client";

const noop = () => undefined;

describe("MuseMessageBubble & MuseChatClient", () => {
  it("renders an askUserChoice card before the text and approval from the following step", () => {
    const message = {
      id: "assistant-1",
      role: "assistant",
      metadata: {},
      parts: [
        { type: "step-start" },
        {
          type: "tool-askUserChoice",
          toolCallId: "choice-1",
          state: "output-available",
          input: { question: "选择要看的电影", options: [{ id: "dune", label: "沙丘" }] },
          output: { selectedId: "dune", selectedLabel: "沙丘" },
        },
        { type: "step-start" },
        { type: "text", text: "已按你的确认继续处理。" },
        {
          type: "tool-acquireSeries",
          toolCallId: "acquire-1",
          state: "approval-requested",
          approval: { id: "approval-1" },
          input: { title: "沙丘", tmdbId: 1, mediaType: "tv", reason: "开始获取" },
        },
      ],
    } as unknown as MuseUIMessage;

    const html = renderToStaticMarkup(
      createElement(MuseMessageBubble, {
        message,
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

    expect(html.indexOf("选择要看的电影")).toBeGreaterThanOrEqual(0);
    expect(html.indexOf("选择要看的电影")).toBeLessThan(html.indexOf("已按你的确认继续处理。"));
    expect(html.indexOf("已按你的确认继续处理。")).toBeLessThan(html.indexOf("approval-card"));
  });

  it("renders composer '+' button as file picker trigger instead of opening brain inspector", () => {
    inspectorSpy.mockClear();
    const emptyHistory: MuseHistoryResponse = {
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

    const html = renderToStaticMarkup(
      createElement(MuseChatClient, {
        initialHistory: emptyHistory,
        initialNowIso: "2026-12-02T00:00:00.000Z",
      }),
    );

    expect(html).toContain('aria-label="添加图片或字幕文件"');
    expect(html).not.toContain('aria-label="打开影伴档案与记忆"');
    expect(html).toContain('accept="image/jpeg,image/png,image/webp,.srt,.ass,.ssa,.vtt"');
    expect(inspectorSpy).toHaveBeenCalledWith(expect.objectContaining({ open: false }));
  });

  it("renders valid image thumbnails and subtitle chips in user bubbles while ignoring invalid file URLs", () => {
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
          url: "/api/muse/attachments/matt_fedcba9876543210fedcba98",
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
    } as unknown as MuseUIMessage;

    const html = renderToStaticMarkup(
      createElement(MuseMessageBubble, {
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

    expect(html).toContain('src="/api/muse/attachments/matt_0123456789abcdef01234567"');
    expect(html).toContain('alt="gundam-poster.png"');
    expect(html).toContain("ASS");
    expect(html).toContain("看看这张海报和字幕");
    expect(html).not.toContain("evil.example.com");
    expect(html).not.toContain("evil-external.png");
    expect(html).not.toContain("evil-data.png");
    expect(html).not.toContain("data:image/png");
  });
});
