import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SettingsAttentionItem } from "../lib/settings-attention";

vi.mock("./dismiss-attention-button", () => ({
  DismissAttentionButton: ({ id }: { id: string }) =>
    createElement("button", { type: "button", "data-dismiss-id": id }, "×"),
}));

import { sectionReminders, SettingsActionInbox } from "./settings-action-inbox";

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

describe("section-owned settings reminders", () => {
  it("renders nothing when items is empty", () => {
    const html = renderToStaticMarkup(createElement(SettingsActionInbox, { items: [] }));
    expect(html).toBe("");
  });

  it("deduplicates occurrences in sectionReminders and renders actions and dismissals", () => {
    const deduped = sectionReminders([...SAMPLE_ITEMS, SAMPLE_ITEMS[0]!], "drives", false);
    expect(deduped).toHaveLength(1);
    const html = renderToStaticMarkup(createElement(SettingsActionInbox, { items: SAMPLE_ITEMS }));
    expect(html.match(/data-dismiss-id=/g)).toHaveLength(3);
    expect(html).not.toContain("rounded-[14px]");
    for (const item of SAMPLE_ITEMS) {
      expect(html).toContain(item.title);
      expect(html).toContain(item.body);
      expect(html).toContain(item.actionLabel);
      expect(html).toContain(`href="${item.href}"`);
      expect(html).toContain(`data-dismiss-id="${item.id}"`);
    }
  });

  it("routes viewer frozen_drive reminders to playback without a broken sync link when SyncSection is unavailable", () => {
    const frozen = SAMPLE_ITEMS[0]!;
    expect(sectionReminders([frozen], "sync", true, false)).toEqual([]);
    expect(sectionReminders([frozen], "playback", true, false)).toEqual([frozen]);
    expect(sectionReminders([frozen], "sync", true, true)).toEqual([frozen]);
    const html = renderToStaticMarkup(createElement(SettingsActionInbox, {
      items: [frozen], viewer: true, syncAvailable: false,
    }));
    expect(html).not.toContain('href="/settings?tab=drives"');
    expect(html).not.toContain("#mediary-sync");
    expect(html).toContain("请联系影院持有人");
    expect(html).toContain(`data-dismiss-id="${frozen.id}"`);
  });
});
