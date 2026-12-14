import { describe, expect, it } from "vitest";
import {
  clampMonotonic,
  interpretTool,
  interpretToolEnd,
  phaseProgress,
  type AgentPhase,
} from "../src/acquisition-v2/activity.js";
import { makeProgressSink } from "../src/acquisition-v2/progress-sink.js";

describe("interpretTool — real agent tool names → cleaned 中文 + phase", () => {
  it("search echoes the keyword", () => {
    expect(interpretTool("searchResources", { keyword: "斗破苍穹 4K" })).toEqual({
      activity: "正在搜索资源:斗破苍穹 4K",
      phase: "search",
    });
  });

  it("transfer / transferUntilLanded → transfer phase with honest copy and link counts", () => {
    expect(interpretTool("transferCandidate", { snapshotId: "s", candidateId: "c" })).toEqual({
      activity: "正在转存资源到网盘…（大资源包可能需要几分钟）",
      phase: "transfer",
    });
    expect(interpretTool("transferUntilLanded", { candidateIds: ["a", "b", "c"] })).toEqual({
      activity: "正在依次尝试 3 个分享链接…",
      phase: "transfer",
    });
  });

  it("synthetic __start and __recovery events render honest lifecycle banners", () => {
    expect(interpretTool("__start", {})).toEqual({
      activity: "正在研判候选资源与入库目录…",
      phase: "search",
    });
    expect(interpretTool("__recovery", {})).toEqual({
      activity: "上一步被模型中断，正在接着整理已落盘文件…",
      phase: "organize",
    });
  });

  it("inspectStaging → verify (post-transfer file check), no ids leaked", () => {
    expect(interpretTool("inspectStaging", {})).toEqual({ activity: "正在核对落盘的视频文件…", phase: "verify" });
  });

  it("inspectTargetDir is EARLY orientation → must NOT weigh as verify (else the bar jumps to ~66% before any transfer)", () => {
    // 2026-06-24 bug: 确认入库目录 runs early (orient the landing dir before transfer),
    // but was classed as `verify` → the monotonic bar jumped to ~66% right after it,
    // before the real search/transfer work. Its progress weight must be LOW.
    const targetDir = interpretTool("inspectTargetDir", { season: 5 });
    expect(targetDir.activity).toBe("正在核对入库目录…");
    expect(targetDir.phase).not.toBe("verify");
    expect(phaseProgress(targetDir.phase)).toBeLessThan(phaseProgress("transfer"));
  });

  it("moveToSeason reads the moves plan: single season names it with file count, multi-season generalizes, movie move", () => {
    expect(interpretTool("moveToSeason", { moves: [{ season: 5, fileIds: ["1", "2"] }] })).toEqual({
      activity: "正在把 2 个文件整理到第 5 季…",
      phase: "organize",
    });
    expect(
      interpretTool("moveToSeason", {
        moves: [
          { season: 1, fileIds: ["a"] },
          { season: 2, fileIds: ["b", "c"] },
        ],
      }),
    ).toEqual({
      activity: "正在按季整理 3 个文件…",
      phase: "organize",
    });
    expect(interpretTool("moveToSeason", { moves: [{ season: 1, fileIds: [] }, { season: 2, fileIds: [] }] })).toEqual({
      activity: "正在按季整理文件…",
      phase: "organize",
    });
    expect(interpretTool("moveToSeason", { moves: [{ fileIds: ["1"] }] }).activity).toBe("正在整理影片文件…");
  });

  it("deleteFiles / flattenMovie → organize (with file count on deleteFiles); discardStaging → finalize", () => {
    expect(interpretTool("deleteFiles", { directory: "staging", fileIds: ["1", "2"] })).toEqual({
      activity: "正在清理 2 个多余文件…",
      phase: "organize",
    });
    expect(interpretTool("flattenMovie", {})).toEqual({
      activity: "正在整理影片文件…",
      phase: "organize",
    });
    expect(interpretTool("discardStaging", {}).phase).toBe("finalize");
  });

  it("markObtained distinguishes checking a movie or episode set from verified file bindings", async () => {
    expect(interpretTool("markObtained", { codes: ["S05E1", "S05E2"] })).toEqual({
      activity: "正在核对 2 集…",
      phase: "mark",
    });
    expect(
      interpretTool("markObtained", {
        episodes: [
          { code: "S01E01", videoFileIds: ["v1"], subtitleFileIds: ["s1"] },
          { code: "S01E02", videoFileIds: ["v2"] },
        ],
      }),
    ).toEqual({
      activity: "正在核对 2 集…",
      phase: "mark",
    });
    expect(
      interpretTool("markObtained", {
        codes: ["S01E01"],
        episodes: [
          { code: "S01E01", videoFileIds: ["v1"] },
          { code: "S01E03", videoFileIds: ["v3"] },
        ],
      }),
    ).toEqual({
      activity: "正在核对 2 集…",
      phase: "mark",
    });
    expect(interpretTool("markObtained", { codes: ["MOVIE"] }).activity).toBe("正在核对影片文件…");
    expect(
      interpretTool("markObtained", {
        episodes: [{ code: "MOVIE", videoFileIds: ["v_movie"] }],
      }).activity,
    ).toBe("正在核对影片文件…");

    const updates: Array<{ activity: string; percent: number; obtained?: number }> = [];
    const sink = makeProgressSink({
      repository: {
        updateWorkflowRunProgress: async (_id, progress) => {
          updates.push({
            activity: progress.activity,
            percent: progress.percent,
            ...(progress.obtained !== undefined ? { obtained: progress.obtained } : {}),
          });
        },
      },
      workflowRunId: "run_1",
      neededHint: 4,
    });
    sink({
      toolName: "markObtained",
      args: {
        episodes: [
          { code: "S01E01", videoFileIds: ["v1"] },
          { code: "S01E02", videoFileIds: ["v2"] },
        ],
      },
      activity: "正在核对 2 集…",
      phase: "mark",
    });
    expect(updates.at(-1)).toEqual({ activity: "正在核对 2 集…", percent: 85, obtained: 0 });
    const args = { episodes: [{ code: "S01E01", videoFileIds: ["v1"] }, { code: "S01E02", videoFileIds: ["v2"] }] };
    sink({ toolName: "markObtained", args, stage: "end", ok: true, ...interpretToolEnd("markObtained", args, { ok: true })! });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(updates.at(-1)).toEqual({ activity: "正在整理入库结果…", percent: 90, obtained: 2 });
  });

  it("finish / reportNoCoverage → finalize; readSkill is silent trace-only meta", () => {
    expect(interpretTool("finish", {}).phase).toBe("finalize");
    expect(interpretTool("reportNoCoverage", { reason: "x" })).toEqual({ activity: "未找到可用资源", phase: "finalize" });
    expect(interpretTool("readSkill", { section: "protocol" })).toEqual({
      activity: "查阅操作手册（protocol）",
      phase: "search",
      silent: true,
    });
  });

  it("viewResourceSnapshot is the pre-warmed 活期文档 review → mapped (not the generic 处理中 fallback)", () => {
    const r = interpretTool("viewResourceSnapshot", {});
    expect(r.activity).not.toBe("处理中…");
    expect(r.activity).toMatch(/候选|预搜|活期文档|浏览/);
    expect(r.phase).toBe("search");
  });

  it("searchResources trims leading/trailing whitespace from the displayed keyword (no stray-space echo)", () => {
    expect(interpretTool("searchResources", { keyword: "  庆余年  " })).toEqual({
      activity: "正在搜索资源:庆余年",
      phase: "search",
    });
  });

  it("never leaks 18-digit ids or paths across any start or end tool message, and falls back for an unknown tool", () => {
    const id18 = "900719925474099301";
    const secretPath = "/Movies/SecretFolder/film.mkv";
    expect(interpretTool("weirdTool", { cid: id18, path: secretPath })).toEqual({
      activity: "处理中…",
      phase: "search",
    });

    const toolCalls: Array<[string, Record<string, unknown>]> = [
      ["__start", { id: id18 }],
      ["__recovery", { path: secretPath }],
      ["readSkill", { section: `${id18}${secretPath}` }],
      ["viewResourceSnapshot", { snapshotId: id18 }],
      ["transferCandidate", { snapshotId: id18, candidateId: id18, storageId: id18 }],
      ["transferUntilLanded", { candidateIds: [id18, "900719925474099302"] }],
      ["inspectStaging", { directoryId: id18 }],
      ["inspectTargetDir", { directoryId: id18, path: secretPath }],
      ["moveToSeason", { moves: [{ season: 1, fileIds: [id18] }] }],
      ["deleteFiles", { directory: "staging", fileIds: [id18] }],
      ["flattenMovie", { directoryId: id18 }],
      ["discardStaging", { directoryId: id18 }],
      ["markObtained", { episodes: [{ code: "S01E01", videoFileIds: [id18] }] }],
      ["viewSubtitleSnapshot", {}],
      ["transferSubtitle", { candidateId: 123456 }],
      ["rejectCurrentSource", { rejections: [{ episode: "S01E01", fileIds: [id18] }] }],
      ["reportReplacement", { results: [{ episode: "S01E01", fileIds: [id18] }] }],
      ["finish", {}],
      ["reportNoCoverage", { reason: secretPath }],
    ];

    for (const [toolName, args] of toolCalls) {
      const start = interpretTool(toolName, args);
      expect(start.activity, `${toolName} start`).not.toMatch(/\d{18}/);
      expect(start.activity, `${toolName} start path`).not.toContain(secretPath);
      for (const ok of [true, false]) {
        const end = interpretToolEnd(toolName, args, { ok });
        if (end) {
          expect(end.activity, `${toolName} end ok=${ok}`).not.toMatch(/\d{18}/);
          expect(end.activity, `${toolName} end path ok=${ok}`).not.toContain(secretPath);
        }
      }
    }
  });
});

describe("interpretToolEnd — honest deliberation status between tool end and next LLM step", () => {
  it("covers all mapped ok / !ok branches and returns null for silent/instantaneous tools", () => {
    expect(interpretToolEnd("transferCandidate", {}, { ok: true })).toEqual({
      activity: "已转存，正在判断下一步…",
      phase: "transfer",
    });
    expect(interpretToolEnd("transferUntilLanded", { candidateIds: ["a", "b"] }, { ok: false })).toEqual({
      activity: "这份资源没转成功，正在判断下一步…",
      phase: "transfer",
    });
    expect(interpretToolEnd("searchResources", { keyword: "高达00" }, { ok: true })).toEqual({
      activity: "搜索完成，正在挑选候选…",
      phase: "pick",
    });
    expect(interpretToolEnd("searchResources", { keyword: "高达00" }, { ok: false })).toEqual({
      activity: "这次搜索没成功，正在判断下一步…",
      phase: "search",
    });
    expect(interpretToolEnd("viewResourceSnapshot", {}, { ok: true })).toEqual({
      activity: "正在挑选候选资源…",
      phase: "pick",
    });
    expect(interpretToolEnd("viewResourceSnapshot", {}, { ok: false })).toBeNull();
    expect(
      interpretToolEnd("moveToSeason", { moves: [{ season: 1, fileIds: ["f1", "f2", "f3"] }] }, { ok: true }),
    ).toEqual({
      activity: "已整理 3 个文件，正在核对下一步…",
      phase: "organize",
    });
    expect(interpretToolEnd("moveToSeason", { moves: [{ season: 1, fileIds: ["f1"] }] }, { ok: false })).toEqual({
      activity: "有文件没移动成功，正在判断下一步…",
      phase: "organize",
    });
    expect(interpretToolEnd("flattenMovie", {}, { ok: true })).toEqual({
      activity: "影片文件已整理，正在判断下一步…",
      phase: "organize",
    });
    expect(interpretToolEnd("flattenMovie", {}, { ok: false })).toBeNull();
    expect(interpretToolEnd("transferSubtitle", { candidateId: 1 }, { ok: true })).toEqual({
      activity: "字幕已保存，正在判断下一步…",
      phase: "organize",
    });
    expect(interpretToolEnd("transferSubtitle", { candidateId: 1 }, { ok: false })).toEqual({
      activity: "字幕没下载成功，继续处理影片…",
      phase: "organize",
    });

    for (const silentEndTool of [
      "readSkill",
      "inspectStaging",
      "inspectTargetDir",
      "deleteFiles",
      "discardStaging",
      "finish",
      "reportNoCoverage",
      "viewSubtitleSnapshot",
    ]) {
      expect(interpretToolEnd(silentEndTool, {}, { ok: true }), silentEndTool).toBeNull();
      expect(interpretToolEnd(silentEndTool, {}, { ok: false }), silentEndTool).toBeNull();
    }
  });
});

describe("phaseProgress — phase-weighted, starts ~5%, never 100% pre-finalize", () => {
  it("bands per phase", () => {
    expect(phaseProgress("search")).toBeGreaterThanOrEqual(5);
    expect(phaseProgress("search")).toBeLessThan(15);
    expect(phaseProgress("transfer")).toBeGreaterThanOrEqual(25);
    expect(phaseProgress("transfer")).toBeLessThanOrEqual(60);
    expect(phaseProgress("finalize")).toBeLessThanOrEqual(99);
  });

  it("mark band driven by the real obtained/needed fraction", () => {
    expect(phaseProgress("mark", 0)).toBe(85);
    expect(phaseProgress("mark", 1)).toBe(95);
    expect(phaseProgress("mark", 0.5)).toBe(90);
  });
});

describe("clampMonotonic — never rewinds", () => {
  it("keeps the larger", () => {
    expect(clampMonotonic(80, 60)).toBe(80);
    expect(clampMonotonic(60, 80)).toBe(80);
  });
});

it("phase order is the canonical 7-phase pipeline", () => {
  const order: AgentPhase[] = ["search", "pick", "transfer", "verify", "organize", "mark", "finalize"];
  const percents = order.map((p) => phaseProgress(p, 0));
  for (let i = 1; i < percents.length; i += 1) {
    expect(percents[i]!).toBeGreaterThanOrEqual(percents[i - 1]!);
  }
});

describe("interpretTool — subtitle tools (mirror contract with buildSandboxToolSet)", () => {
  it("viewSubtitleSnapshot → 浏览字幕候选 (pick, not the generic fallback)", () => {
    expect(interpretTool("viewSubtitleSnapshot", {})).toEqual({ activity: "正在浏览字幕候选…", phase: "pick" });
  });

  it("transferSubtitle → 下载字幕到本地 (organize band — post-video side work)", () => {
    expect(interpretTool("transferSubtitle", { candidateId: 713570 })).toEqual({ activity: "正在下载字幕到本地…", phase: "organize" });
  });
});
