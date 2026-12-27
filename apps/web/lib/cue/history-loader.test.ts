import { beforeEach, describe, expect, it, vi } from "vitest";
import { FREE_LLM_PRESET, InMemoryWorkflowRepository, type NotificationEvent } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

let repo = new InMemoryWorkflowRepository();
const ACCOUNT_ID = "acct_default";

vi.mock("../demo-mode", () => ({
  isDemoMode: () => false,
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

import { loadCueHistoryData, resolveCueModelLabel } from "./history-loader";
import { executeCueSegmentRollover } from "./slash-commands";
import { CONNECTOR_REGISTRY_KEY } from "../connector-registry";

it("retires an old setup link after a matching check, without rewriting the movie receipt or its stored history", async () => {
  repo = new InMemoryWorkflowRepository();
  const createdAt = "2026-12-17T12:00:00Z";
  const output = { status: "unavailable", sourceSetup: "repair", checkedAt: Date.parse(createdAt), mediaType: "movie", title: "影展" };
  const partsJson = JSON.stringify([{ type: "tool-checkMovieResources", state: "output-available", output }]);
  await repo.appendMuseMessage({ id: "probe", accountId: ACCOUNT_ID, role: "assistant", partsJson, channel: "web", createdAt });
  await repo.upsertConnectedStorage({ id: "q", accountId: ACCOUNT_ID, provider: "quark", providerUid: "fixture", payload: { cookie: "fake" }, createdAt });
  const history = async () => (await loadCueHistoryData({ daily: true, storageId: "q" })).messages[0]?.parts[0];
  const save = async (channel: string, observedAt: string) => repo.setAccountSetting(ACCOUNT_ID, CONNECTOR_REGISTRY_KEY, JSON.stringify({
    v: 1, rev: 1, items: [{ id: "098182b3-d45e-4d9e-8540-047754b4cfc0", rev: 1, baseUrl: "https://private.invalid",
      origin: "https://private.invalid", networkClass: "public", enabled: true, hasToken: false, createdAt, updatedAt: createdAt,
      lastHealth: { status: "ok", outcome: "found", matched: [channel], observedAt },
      manifest: { protocol: "mediary-connector", protocolVersion: 1, name: "Local", version: "1.0.0",
        capabilities: { media: ["quark", "magnet"], subtitles: "none" } } }],
  }));
  await save("quark", "2026-12-17T11:00:00Z");
  expect(await history()).toEqual({ type: "tool-checkMovieResources", state: "output-available", output });
  await save("magnet", "2026-12-17T12:05:00Z");
  expect(await history()).toEqual({ type: "tool-checkMovieResources", state: "output-available", output });
  await save("quark", "2026-12-17T12:06:00Z");
  expect(await history()).toMatchObject({ output: { ...output, setupResolved: true } });
  expect((await repo.listMuseMessages(ACCOUNT_ID, { limit: 1 }))[0]?.partsJson).toBe(partsJson);
});

it("labels the selected free Kilo model with its actual ID", async () => {
  const modelId = "nvidia/nemotron-3.5-lightning:free";
  await repo.setAccountSetting(ACCOUNT_ID, "llm_base_url", FREE_LLM_PRESET.baseURL);
  await repo.setAccountSetting(ACCOUNT_ID, "llm_model_id", modelId);
  expect(await resolveCueModelLabel(ACCOUNT_ID)).toBe(`内置免费体验（${modelId}）`);
});

describe("loadCueHistoryData attentionItems + skills SSR payload (§2.3, §2.6)", () => {
  beforeEach(() => {
    repo = new InMemoryWorkflowRepository();
  });

  it("populates drive_frozen, retriable_failed_run, transfer_failed, foreign_work_detected, and built-in skills while excluding routine no_coverage", async () => {
    const now = new Date().toISOString();

    await repo.upsertConnectedStorage({
      id: "cs_frozen_1",
      accountId: ACCOUNT_ID,
      provider: "pan115",
      providerUid: "u_115",
      label: "115 主力盘",
      payload: {},
      createdAt: now,
    });
    await repo.setConnectedStorageStatus("cs_frozen_1", "frozen", "会话已过期", now);

    await repo.saveWorkflowRunSnapshot({
      accountId: ACCOUNT_ID,
      connectedStorageId: "cs_frozen_1",
      title: {
        id: "tmdb_movie_693134",
        tmdbId: 693134,
        type: "movie",
        title: "沙丘2",
        originalTitle: "Dune: Part Two",
        year: 2024,
        aliases: [],
      },
      season: {
        id: "tmdb_movie_693134_s1",
        mediaTitleId: "tmdb_movie_693134",
        seasonNumber: 1,
        status: "active",
        qualityPreference: "4K",
        storageDirectoryId: "dir_1",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "run_retriable_1",
        kind: "movie_init",
        status: "failed",
        trackedSeasonId: "tmdb_movie_693134_s1",
        startedAt: now,
        finishedAt: now,
        auditEvents: [],
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const notifications: NotificationEvent[] = [
      {
        id: "n_retriable",
        workflowRunId: "run_retriable_1_s1",
        kind: "transfer_failed",
        title: "沙丘2 获取失败",
        body: "网盘连接超时",
        createdAt: now,
      },
      {
        id: "n_failed_no_snap",
        workflowRunId: "run_non_retriable",
        kind: "transfer_failed",
        title: "星际穿越 获取异常",
        body: "候选死链",
        createdAt: now,
      },
      {
        id: "n_foreign",
        workflowRunId: "run_foreign_2",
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

    const daily = await loadCueHistoryData({ daily: true });
    expect(daily.drives.map((d) => d.id)).toContain("cs_frozen_1");
    expect(daily.workspaceFiles).toEqual([]);
    expect(daily.memories).toEqual([]);
    expect(daily.modelLabel).toBe("");
    expect(daily.rollingSummary).toBeNull();
    expect(repo.listNotifications).not.toHaveBeenCalled();
    const payload = await loadCueHistoryData();

    // Core root workspace docs loaded on SSR without extra roundtrip
    expect(payload.workspaceFiles.map(f => f.path)).toEqual(["SOUL.md", "MEMORY.md"]);

    expect(
      payload.attentionItems.map((item) => ({
        id: item.id,
        kind: item.kind,
        workflowRunId: item.workflowRunId ?? null,
        actionHref: item.actionHref ?? null,
        actionLabel: item.actionLabel ?? null,
      })),
    ).toEqual([
      {
        id: "drive_cs_frozen_1",
        kind: "drive_frozen",
        workflowRunId: null,
        actionHref: "/settings?tab=drives",
        actionLabel: "去重新绑定",
      },
      {
        id: "n_retriable",
        kind: "retriable_failed_run",
        workflowRunId: "run_retriable_1",
        actionHref: null,
        actionLabel: "重试",
      },
      {
        id: "n_failed_no_snap",
        kind: "transfer_failed",
        workflowRunId: "run_non_retriable",
        actionHref: null,
        actionLabel: null,
      },
      {
        id: "n_foreign",
        kind: "foreign_work_detected",
        workflowRunId: "run_foreign_2",
        actionHref: "/foreign-work/run_foreign_2",
        actionLabel: "去核查处理",
      },
    ]);
  });

  it("scopes initial history to active segment after /new rollover and expands archived segments inclusively via before cursor", async () => {
    await repo.appendMuseMessage({
      id: "arch_u1",
      accountId: ACCOUNT_ID,
      role: "user",
      partsJson: JSON.stringify([{ type: "text", text: "第一段旧话题提问" }]),
      channel: "web",
      createdAt: "2026-12-03T08:00:00.000Z",
    });
    await repo.appendMuseMessage({
      id: "arch_a1",
      accountId: ACCOUNT_ID,
      role: "assistant",
      partsJson: JSON.stringify([{ type: "text", text: "第一段旧话题回答" }]),
      channel: "web",
      createdAt: "2026-12-03T08:00:10.000Z",
    });

    await executeCueSegmentRollover({
      repo,
      accountId: ACCOUNT_ID,
      nowIso: "2026-12-03T09:00:00.000Z",
    });

    // 1. Immediately after /new (empty active segment): messages=[], hasArchivedSegments=true, hasMore=true
    const emptyActive = await loadCueHistoryData();
    expect(emptyActive.messages).toEqual([]);
    expect(emptyActive.hasArchivedSegments).toBe(true);
    expect(emptyActive.hasMore).toBe(true);
    expect(emptyActive.nextBeforeCursor).not.toBeNull();
    expect(emptyActive.segmentMarkers).toEqual([
      {
        afterMessageId: "arch_a1",
        createdAt: "2026-12-03T08:00:10.000Z",
        rolledAt: "2026-12-03T09:00:00.000Z",
      },
    ]);

    // Expanding archived segment from empty active segment includes the boundary message `arch_a1` itself!
    const expandedFromEmpty = await loadCueHistoryData({
      before: emptyActive.nextBeforeCursor!,
      limit: 40,
    });
    expect(expandedFromEmpty.messages.map((m) => m.id)).toEqual(["arch_u1", "arch_a1"]);
    expect(expandedFromEmpty.hasMore).toBe(false);

    // 2. Append a turn in the new segment and verify initial load returns ONLY the new segment
    await repo.appendMuseMessage({
      id: "fresh_u1",
      accountId: ACCOUNT_ID,
      role: "user",
      partsJson: JSON.stringify([{ type: "text", text: "新话题第一句" }]),
      channel: "telegram",
      createdAt: "2026-12-03T09:05:00.000Z",
    });

    const withNewTurn = await loadCueHistoryData();
    expect(withNewTurn.messages.map((m) => m.id)).toEqual(["fresh_u1"]);
    expect(withNewTurn.hasArchivedSegments).toBe(true);
    expect(withNewTurn.hasMore).toBe(true);
    expect(withNewTurn.nextBeforeCursor).toEqual({
      createdAt: "2026-12-03T09:05:00.000Z",
      id: "fresh_u1",
    });

    const expandedBeforeFresh = await loadCueHistoryData({
      before: withNewTurn.nextBeforeCursor!,
      limit: 40,
    });
    expect(expandedBeforeFresh.messages.map((m) => m.id)).toEqual(["arch_u1", "arch_a1"]);
  });
});

it("withholds the token of a header-only route from host Cue labels", async () => {
  const runtime = await import("../workflow-runtime");
  const route = vi.spyOn(runtime, "resolveAgentModelConfig").mockResolvedValue({
    source: "db", modelId: "model-abc123", baseURL: "https://example.com/v1", customHeaders: { "x-auth": "Bearer abc123" },
  });
  try { expect(await resolveCueModelLabel(ACCOUNT_ID)).toBe("模型状态暂不可用"); }
  finally { route.mockRestore(); }
});

it("does not claim an incomplete inherited model is configured", async () => {
  const runtime = await import("../workflow-runtime");
  const route = vi.spyOn(runtime, "resolveAgentModelConfig").mockResolvedValue({ source: "env", modelId: "missing-url" });
  try { expect(await resolveCueModelLabel(ACCOUNT_ID)).toBe("未配置模型"); }
  finally { route.mockRestore(); }
});

it("withholds exact metadata header echoes in host Cue history", async () => {
  const runtime = await import("../workflow-runtime");
  const route = vi.spyOn(runtime, "resolveAgentModelConfig").mockResolvedValue({
    source: "db", modelId: "tenant-private", baseURL: "https://example.com/v1", customHeaders: { "X-Title": "tenant-private" },
  });
  try { expect(await resolveCueModelLabel(ACCOUNT_ID)).toBe("模型状态暂不可用"); }
  finally { route.mockRestore(); }
});
