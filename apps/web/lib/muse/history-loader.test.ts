import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository, type NotificationEvent } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

let repo = new InMemoryWorkflowRepository();
const ACCOUNT_ID = "acct_default";

vi.mock("../demo-mode", () => ({
  isDemoMode: () => false,
}));

vi.mock("./brain-files", () => ({
  loadMuseBrainDocs: async () => [],
}));

vi.mock("../workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../workflow-runtime")>("../workflow-runtime");
  return {
    ...actual,
    ensureDemoSeeded: async () => undefined,
    getCurrentAccountId: async () => ACCOUNT_ID,
    getActiveWorkspaceScope: async () => ({ accountId: ACCOUNT_ID, connectedStorageId: null }),
    getWorkflowRepository: () => repo,
    getAccountScopedSettings: (acctId: string) => actual.getAccountScopedSettings(acctId, repo),
  };
});

import { loadMuseHistoryData } from "./history-loader";

describe("loadMuseHistoryData attentionItems consistency with isSpaceAttentionNotice", () => {
  beforeEach(() => {
    repo = new InMemoryWorkflowRepository();
  });

  it("includes transfer_failed and foreign_work_detected while excluding routine no_coverage", async () => {
    const now = new Date().toISOString();
    const notifications: NotificationEvent[] = [
      {
        id: "n_failed",
        workflowRunId: "run_1",
        kind: "transfer_failed",
        title: "沙丘2 获取失败",
        body: "转存失败",
        createdAt: now,
      },
      {
        id: "n_foreign",
        workflowRunId: "run_2",
        kind: "foreign_work_detected",
        title: "检测到其他作品",
        body: "目录出现未知影片",
        createdAt: now,
      },
      {
        id: "n_nocov",
        workflowRunId: "run_3",
        kind: "no_coverage",
        title: "未找到资源",
        body: "暂未搜到新集",
        createdAt: now,
      },
    ];
    vi.spyOn(repo, "listNotifications").mockResolvedValue(notifications);

    const payload = await loadMuseHistoryData();
    expect(payload.attentionItems.map((item) => ({ id: item.id, kind: item.kind }))).toEqual([
      { id: "n_failed", kind: "transfer_failed" },
      { id: "n_foreign", kind: "foreign_work_detected" },
    ]);
  });
});
