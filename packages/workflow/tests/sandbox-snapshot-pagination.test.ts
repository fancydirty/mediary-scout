import { describe, expect, it } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2, type ResourceSnapshotV2 } from "../src/acquisition-v2/fake-provider.js";
import { JEV_UNCERTAIN_LEGEND } from "../src/jev-judge.js";

describe("TaskSandbox.viewResourceSnapshot — overview & pagination (§2.8)", () => {
  it("preserves overview mode (round-robin multi-brand / 120 single-brand) with updated pagination hint and pages sequentially by offset/limit", async () => {
    const quark = Array.from({ length: 150 }, (_, i) => ({
      id: `q${i + 1}`,
      title: `高达00 夸克 #${i + 1}`,
      drive: "quark",
      driveLabel: "夸克",
    }));
    const pan115 = Array.from({ length: 100 }, (_, i) => ({
      id: `p${i + 1}`,
      title: `高达00 115 #${i + 1}`,
      drive: "115",
      driveLabel: "115",
    }));
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({
        results: { 高达00: [...quark, ...pan115] },
      }),
      need: ["S01E01"],
    });
    await sandbox.primeRawSnapshot("高达00");

    // 1. No-arg overview mode: 60 quark + 60 115 = 120 rows, shownRange=null, new pagination footer
    const overview = sandbox.viewResourceSnapshot();
    expect(overview.candidateCount).toBe(250);
    expect(overview.totalCount).toBe(250);
    expect(overview.shownRange).toBeNull();
    expect(overview.hasMore).toBe(true);
    expect(overview.nextOffset).toBeUndefined();
    expect(overview.document).toContain("[q1] 高达00 夸克 #1 · 夸克\n");
    expect(overview.document).toContain("[p1] 高达00 115 #1 · 115\n");
    expect(overview.document).toContain(
      "… 还有 130 条未显示（共 250 条）。按原始顺序分页通读：viewResourceSnapshot({ offset: 0 })，每页 120 条。",
    );
    expect(overview.document).not.toContain("繁体");

    // 2. Paginated mode: default limit=120 in original order (c0..c119 = q1..q120)
    const page1 = sandbox.viewResourceSnapshot({ offset: 0 });
    expect(page1.shownRange).toEqual({ from: 1, to: 120 });
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(120);
    expect(page1.document).toContain("[q1] 高达00 夸克 #1 · 夸克\n");
    expect(page1.document).toContain("[q120] 高达00 夸克 #120 · 夸克\n");
    expect(page1.document).not.toContain("[p1]");

    // 3. Clamp limit upper bound to 200 & exact final page
    const page2 = sandbox.viewResourceSnapshot({ offset: 120, limit: 999 });
    expect(page2.shownRange).toEqual({ from: 121, to: 250 });
    expect(page2.hasMore).toBe(false);
    expect(page2.nextOffset).toBeUndefined();
    expect(page2.document).toContain("[q121] 高达00 夸克 #121 · 夸克\n");
    expect(page2.document).toContain("[p100] 高达00 115 #100 · 115\n");

    // 4. Lower bound limit=1 & out-of-range offset
    const singleRow = sandbox.viewResourceSnapshot({ offset: 249, limit: 1 });
    expect(singleRow.shownRange).toEqual({ from: 250, to: 250 });
    expect(singleRow.hasMore).toBe(false);

    const outOfRange = sandbox.viewResourceSnapshot({ offset: 500, limit: 50 });
    expect(outOfRange.totalCount).toBe(250);
    expect(outOfRange.shownRange).toBeNull();
    expect(outOfRange.hasMore).toBe(false);
    expect(outOfRange.nextOffset).toBeUndefined();
    expect(outOfRange.document).toContain("250");
  });

  it("evaluates Jev ⚠ uncertainty suppression independently per page", async () => {
    // 24 candidates: first 12 have only 1 uncertain candidate (flag kept on page 1),
    // next 12 have 10/12 uncertain candidates (noise-suppressed on page 2!).
    const candidates = Array.from({ length: 24 }, (_, i) => ({
      id: `c${i}`,
      title: `候选 #${i + 1}`,
    }));
    const prefilterScores: Record<string, number> = {};
    for (let i = 0; i < 24; i += 1) {
      if (i === 2) prefilterScores[`c${i}`] = 0.52;
      else if (i < 12) prefilterScores[`c${i}`] = 0.95;
      else if (i < 22) prefilterScores[`c${i}`] = 0.51;
      else prefilterScores[`c${i}`] = 0.92;
    }

    const sandbox = new TaskSandbox({
      provider: {
        search: async (keyword: string): Promise<ResourceSnapshotV2> => ({
          id: "snap_jev_pages",
          keyword,
          candidates,
          prefilterScores,
        }),
      },
      need: ["S01E01"],
    });
    await sandbox.primeRawSnapshot("测试");

    const p1 = sandbox.viewResourceSnapshot({ offset: 0, limit: 12 });
    expect(p1.shownRange).toEqual({ from: 1, to: 12 });
    expect(p1.document).toContain("[c2] 候选 #3 ⚠ 相关度存疑(0.52)\n");
    expect(p1.document).toContain(JEV_UNCERTAIN_LEGEND);
    expect(p1.document).not.toContain("没有逐条标 ⚠");

    const p2 = sandbox.viewResourceSnapshot({ offset: 12, limit: 12 });
    expect(p2.shownRange).toEqual({ from: 13, to: 24 });
    expect(p2.document).not.toContain("⚠ 相关度存疑");
    expect(p2.document).not.toContain(JEV_UNCERTAIN_LEGEND);
    expect(p2.document).toContain("没有逐条标 ⚠");
  });
});
