import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MuseUIMessage } from "../../lib/muse/shared";

vi.mock("streamdown", () => ({ Streamdown: ({ children }: { children: import("react").ReactNode }) => createElement("div", null, children) }));
vi.mock("next/link", () => ({ default: ({ children, ...props }: Record<string, unknown>) => createElement("a", props, children as never) }));
vi.mock("./muse-approval-deck", () => ({
  LegacyConfirmationBadge: () => null,
  MuseApprovalDeck: () => createElement("div", { "data-testid": "approval" }, "approval-card"),
}));
vi.mock("./muse-companion-inspector", () => ({ MuseCompanionInspector: () => null }));

import { MuseMessageBubble } from "./muse-chat-client";

const noop = () => undefined;

describe("MuseMessageBubble chronological rendering", () => {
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

    const html = renderToStaticMarkup(createElement(MuseMessageBubble, {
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
    }));

    expect(html.indexOf("选择要看的电影")).toBeGreaterThanOrEqual(0);
    expect(html.indexOf("选择要看的电影")).toBeLessThan(html.indexOf("已按你的确认继续处理。"));
    expect(html.indexOf("已按你的确认继续处理。")).toBeLessThan(html.indexOf("approval-card"));
  });
});
