import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SettingsAttentionItem } from "../lib/settings-attention";

vi.mock("./dismiss-attention-button", () => ({
  DismissAttentionButton: ({ id }: { id: string }) =>
    createElement("button", { type: "button", "data-dismiss-id": id }, "×"),
}));

import { SettingsActionInbox } from "./settings-action-inbox";

const SAMPLE_ITEMS: SettingsAttentionItem[] = [
  {
    id: "frozen:sto_1",
    kind: "frozen_drive",
    severity: "blocker",
    title: "115 网盘 已失效",
    body: "重新扫码或重新绑定即可恢复，不影响已有媒体库。",
    actionLabel: "去处理",
    href: "/settings?tab=drives",
  },
  {
    id: "missing_llm",
    kind: "missing_llm",
    severity: "warning",
    title: "还没配置 AI 模型",
    body: "填写 Base URL 和模型名后才能自动搜索与获取。",
    actionLabel: "去填写",
    href: "/settings?tab=services",
  },
  {
    id: "update:abcdef1",
    kind: "update_available",
    severity: "info",
    title: "有新版本可用",
    body: "当前 v1.5 · 新版本 v1.6。",
    actionLabel: "去更新",
    href: "/settings?tab=update",
  },
];

describe("SettingsActionInbox single-layer surface", () => {
  it("renders nothing when items is empty", () => {
    const html = renderToStaticMarkup(createElement(SettingsActionInbox, { items: [] }));
    expect(html).toBe("");
  });

  it("renders items on a single quiet surface with divide-y and zero border-l-[3px] colored bars", () => {
    const html = renderToStaticMarkup(createElement(SettingsActionInbox, { items: SAMPLE_ITEMS }));
    expect(html).toContain("需要处理（3）");
    expect(html).toContain("rounded-[14px]");
    expect(html).toContain("bg-[var(--m2-paper-1)]");
    expect(html).toContain("divide-y divide-[var(--m2-rule-subtle)]");
    expect(html).not.toContain("border-l-[3px]");
    expect(html).not.toContain("border-l-[var(");

    for (const item of SAMPLE_ITEMS) {
      expect(html).toContain(item.title);
      expect(html).toContain(item.body);
      expect(html).toContain(item.actionLabel);
      expect(html).toContain(`href="${item.href}"`);
      expect(html).toContain(`data-dismiss-id="${item.id}"`);
    }
  });
});
