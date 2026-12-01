import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("next/link", () => ({ default: ({ children, ...props }: Record<string, unknown>) => createElement("a", props, children as never) }));
import { MuseApprovalDeck, type PendingApprovalCardItem } from "./muse-approval-deck";

const pending: PendingApprovalCardItem = {
  toolCallId: "call-1",
  approvalId: "approval-1",
  toolName: "acquireMovie",
  state: "approval-requested",
  input: { tmdbId: 1, mediaType: "movie", title: "测试影片", reason: "加入获取队列", storageId: "cs_explicit" },
};

describe("MuseApprovalDeck", () => {
  it("omits the manual drive picker while preserving a tool-provided storage id on approval", () => {
    const onApprove = vi.fn();
    const html = renderToStaticMarkup(createElement(MuseApprovalDeck, {
      items: [pending],
      isHistoricalMessage: false,
      drives: [{ id: "drive-1", label: "盘一", status: "active" }],
      defaultStorageId: "drive-1",
      disabled: false,
      onApprove,
      onReject: vi.fn(),
    }));
    expect(html).not.toContain("选择目标网盘");
    expect(html).not.toContain("存入网盘");
    expect(pending.input.storageId).toBe("cs_explicit");
  });
});
