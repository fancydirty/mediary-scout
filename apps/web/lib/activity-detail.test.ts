import { describe, expect, it } from "vitest";
import {
  InMemoryWorkflowRepository,
  type AgentStep,
  type PersistWorkflowRunSnapshotInput,
  type WorkflowStatus,
} from "@media-track/workflow";
import { deriveActivityStages, getActivityRunDetail, summarizeStepArgs } from "./activity-detail";

function makeRunSnapshot(input: {
  id: string;
  status: WorkflowStatus;
  accountId?: string;
  connectedStorageId?: string | null;
}): PersistWorkflowRunSnapshotInput {
  return {
    ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId !== undefined ? { connectedStorageId: input.connectedStorageId } : {}),
    title: {
      id: "t1",
      tmdbId: 97546,
      type: "tv",
      title: "足球教练",
      originalTitle: "Ted Lasso",
      year: 2026,
      aliases: [],
      posterPath: "/ted.jpg",
    },
    season: {
      id: "t1_s4",
      mediaTitleId: "t1",
      seasonNumber: 4,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "d1",
      totalEpisodes: 10,
      latestAiredEpisode: 3,
      latestAiredSource: "metadata",
    },
    workflowRun: {
      id: input.id,
      kind: "type2_init",
      status: input.status,
      trackedSeasonId: "t1_s4",
      startedAt: "2026-12-03T10:00:00.000Z",
      finishedAt: input.status === "running" || input.status === "queued" ? null : "2026-12-03T10:01:20.000Z",
      auditEvents: [
        { type: "selection_preference_applied", message: "已应用网盘优先级 https://secret.example/token=123" },
      ],
      ...(input.status === "running"
        ? {
            progress: {
              activity: "正在转存到网盘…",
              phase: "transfer",
              percent: 42,
              updatedAt: "2026-12-03T10:00:30.000Z",
              obtained: 1,
              needed: 3,
            },
          }
        : {}),
    },
    episodes: [
      {
        trackedSeasonId: "t1_s4",
        episodeCode: "S04E01",
        airDate: null,
        title: "Ep 1",
        airStatus: "aired",
        obtained: true,
        metadataStatus: "confirmed",
        verifiedFileIds: ["f1"],
      },
      {
        trackedSeasonId: "t1_s4",
        episodeCode: "S04E02",
        airDate: null,
        title: "Ep 2",
        airStatus: "aired",
        obtained: false,
        metadataStatus: "confirmed",
        verifiedFileIds: [],
      },
      {
        trackedSeasonId: "t1_s4",
        episodeCode: "S04E03",
        airDate: null,
        title: "Ep 3",
        airStatus: "aired",
        obtained: false,
        metadataStatus: "confirmed",
        verifiedFileIds: [],
      },
    ],
    resourceSnapshots: [
      {
        id: "snap_1",
        provider: "pansou",
        keyword: "足球教练",
        createdAt: "2026-12-03T10:00:01.000Z",
        candidates: [
          {
            id: "s1-1",
            snapshotId: "snap_1",
            index: 0,
            title: "Ted.Lasso.S04.2160p.WEB-DL",
            type: "magnet",
            source: "prowlarr",
            providerPayload: { url: "magnet:?xt=urn:btih:secret123" },
          },
        ],
      },
    ],
    decisions: [],
    transferAttempts: [
      {
        id: "ta_1",
        workflowRunId: input.id,
        candidateId: "s1-1",
        status: "succeeded",
        providerMessage: "转存完成 https://internal.api/secret",
        materializedFileIds: ["m1", "m2"],
      },
    ],
    notifications: [],
  };
}

describe("summarizeStepArgs", () => {
  it("extracts concise non-secret summaries and redacts links", () => {
    expect(summarizeStepArgs("searchResources", { keyword: "Ted Lasso" })).toBe("关键词：Ted Lasso");
    expect(
      summarizeStepArgs("transferCandidate", {
        candidateId: "s1-1",
        fallbackReason: "磁力来源 https://secret.site/x 缺第4季",
      }),
    ).toBe("候选 s1-1 · 回退：磁力来源 [链接已隐藏] 缺第4季");
    expect(
      summarizeStepArgs("moveToSeason", {
        moves: [{ season: 4, fileIds: ["fid_secret_1", "fid_secret_2"] }],
      }),
    ).toBe("第 4 季 · 2 个文件");
    expect(summarizeStepArgs("markObtained", { codes: ["S04E01", "S04E02"] })).toBe("S04E01, S04E02");
    expect(
      summarizeStepArgs("markObtained", {
        codes: ["S01E01", "S01E02", "S01E03", "S01E04", "S01E05", "S01E06", "S01E07"],
      }),
    ).toBe("共 7 集（S01E01–S01E07）");
    expect(summarizeStepArgs("transferSubtitle", { candidateId: 733847 })).toBe("字幕包 #733847");
    expect(summarizeStepArgs("searchResources", { _truncated: true })).toBeNull();
  });
});

describe("deriveActivityStages", () => {
  const sampleSteps: AgentStep[] = [
    { ordinal: 0, toolName: "viewResourceSnapshot", args: {}, activity: "正在浏览候选资源…", phase: "search", at: "2026-12-03T10:00:05.000Z" },
    { ordinal: 1, toolName: "transferCandidate", args: { candidateId: "s1-1" }, activity: "正在转存到网盘…", phase: "transfer", at: "2026-12-03T10:00:15.000Z" },
  ];

  it("marks passed stages done, active stage active, and trailing stages pending for running runs", () => {
    const stages = deriveActivityStages({ steps: sampleSteps, runStatus: "running", currentPhase: "transfer" });
    expect(stages.map((s) => [s.id, s.status])).toEqual([
      ["search", "done"],
      ["pick", "done"],
      ["transfer", "active"],
      ["verify", "pending"],
      ["organize", "pending"],
      ["mark", "pending"],
      ["finalize", "pending"],
    ]);
  });

  it("marks last reached stage failed for failed runs", () => {
    const stages = deriveActivityStages({ steps: sampleSteps, runStatus: "failed" });
    expect(stages.find((s) => s.id === "search")?.status).toBe("done");
    expect(stages.find((s) => s.id === "transfer")?.status).toBe("failed");
    expect(stages.find((s) => s.id === "verify")?.status).toBe("pending");
  });

  it("marks all stages pending for queued runs", () => {
    const stages = deriveActivityStages({ steps: [], runStatus: "queued" });
    expect(stages.every((s) => s.status === "pending")).toBe(true);
  });
});

describe("getActivityRunDetail", () => {
  it("returns full sanitized stages, steps, transfers, and enforces workspace scope fail-closed", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.saveWorkflowRunSnapshot(
      makeRunSnapshot({ id: "run_1", status: "running", accountId: "acct_a", connectedStorageId: "cs_1" }),
    );
    await repo.appendAgentStep("run_1", {
      ordinal: 0,
      toolName: "searchResources",
      args: { keyword: "Ted Lasso" },
      activity: "正在搜索资源:Ted Lasso",
      phase: "search",
      apiCalls: 2,
      at: "2026-12-03T10:00:05.000Z",
    });

    // Wrong account or wrong drive -> null (fail-closed)
    expect(
      await getActivityRunDetail({ repository: repo, runId: "run_1", accountId: "acct_b", connectedStorageId: "cs_1" }),
    ).toBeNull();
    expect(
      await getActivityRunDetail({ repository: repo, runId: "run_1", accountId: "acct_a", connectedStorageId: "cs_2" }),
    ).toBeNull();

    // Matching scope -> full detail with sanitized messages & candidate title
    const detail = await getActivityRunDetail({
      repository: repo,
      runId: "run_1",
      accountId: "acct_a",
      connectedStorageId: "cs_1",
    });
    expect(detail).not.toBeNull();
    expect(detail!.kindLabel).toBe("首次获取");
    expect(detail!.episodes).toEqual({
      airedTotal: 3,
      obtainedCount: 1,
      missingCodes: ["S04E02", "S04E03"],
    });
    expect(detail!.steps).toHaveLength(1);
    expect(detail!.steps[0]!.summary).toBe("关键词：Ted Lasso");
    expect(detail!.steps[0]!.apiCalls).toBe(2);
    expect(detail!.transfers[0]).toEqual({
      id: "ta_1",
      candidateLabel: "Ted.Lasso.S04.2160p.WEB-DL",
      status: "succeeded",
      message: "转存完成 [链接已隐藏]",
      fileCount: 2,
    });
    expect(detail!.auditEvents[0]!.message).toContain("[链接已隐藏]");
  });
});
