import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import {
  MUSE_BRAIN_DOC_IDS,
  deterministicConsolidateMemories,
  deterministicExtractImportedMemories,
  inferMemoryPrefix,
  loadMuseBrainDocs,
  resetMuseBrainDoc,
  saveMuseBrainDoc,
} from "./brain-files";
import { buildCueSystemPrompt as buildMuseSystemPrompt } from "./cue-tools";

describe("Muse cognitive brain files & memory consolidation", () => {
  it("loads starter defaults, saves custom docs, and resets cleanly without losing others", async () => {
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_test";

    const initial = await loadMuseBrainDocs(repo, accountId);
    expect(initial.map((d) => d.id)).toEqual([...MUSE_BRAIN_DOC_IDS]);
    expect(initial.every((d) => !d.isCustomized)).toBe(true);
    expect(initial.find((d) => d.id === "soul")?.filename).toBe("SOUL.md");

    const saved = await saveMuseBrainDoc(repo, accountId, "soul", "# 自定义性格\n- 毒舌影评人风格，不剧透", "2026-11-30T08:00:00.000Z");
    expect(saved.isCustomized).toBe(true);
    expect(saved.content).toContain("毒舌影评人");
    expect(saved.updatedAt).toBe("2026-11-30T08:00:00.000Z");

    const reloaded = await loadMuseBrainDocs(repo, accountId);
    expect(reloaded.find((d) => d.id === "soul")?.isCustomized).toBe(true);
    expect(reloaded.find((d) => d.id === "user")?.isCustomized).toBe(false);

    const reset = await resetMuseBrainDoc(repo, accountId, "soul");
    expect(reset.isCustomized).toBe(false);
    expect(reset.content).toContain("私人影院搭子");
  });

  it("keeps buildMuseSystemPrompt static prefix identical for prompt caching and injects only customized brain docs", async () => {
    const repo = new InMemoryWorkflowRepository();
    const defaultDocs = await loadMuseBrainDocs(repo, "acct_1");
    await saveMuseBrainDoc(repo, "acct_1", "soul", "说话极简，像影迷老友。");
    await saveMuseBrainDoc(repo, "acct_1", "tools", "客厅用 Apple TV 4K + Infuse。");
    const customDocs = await loadMuseBrainDocs(repo, "acct_1");

    const promptA = buildMuseSystemPrompt({
      memories: [],
      existingSpaces: [],
      threadState: null,
      brainDocs: defaultDocs,
    });
    const promptB = buildMuseSystemPrompt({
      memories: [{ id: "m1", accountId: "acct_1", key: "avoid:horror", content: "不看恐怖片", updatedAt: "2026-11-30T00:00:00Z" }],
      existingSpaces: [],
      threadState: null,
      brainDocs: customDocs,
    });

    const staticMarker = "8. 如果用户在审批卡选择了暂不执行";
    const prefixA = promptA.slice(0, promptA.indexOf(staticMarker) + staticMarker.length);
    const prefixB = promptB.slice(0, promptB.indexOf(staticMarker) + staticMarker.length);
    const dynamicA = promptA.slice(prefixA.length);
    const dynamicB = promptB.slice(prefixB.length);
    expect(prefixA).toBe(prefixB);
    expect(dynamicA).not.toContain("【影伴性格 (SOUL.md)】");
    expect(dynamicB).toContain("【影伴性格 (SOUL.md)】");
    expect(dynamicB).toContain("说话极简，像影迷老友。");
    expect(dynamicB).toContain("【设备与网盘备忘 (TOOLS.md)】");
    expect(dynamicB).toContain("Apple TV 4K + Infuse");
  });

  it("deduplicates memories preferring newest entries and extracts structured imported bullets", () => {
    const res = deterministicConsolidateMemories([
      { id: "1", accountId: "a", key: "avoid:horror_old", content: "绝不看恐怖片", updatedAt: "2026-11-01T00:00:00Z" },
      { id: "2", accountId: "a", key: "avoid:horror_new", content: "绝不看恐怖片！", updatedAt: "2026-11-29T00:00:00Z" },
      { id: "3", accountId: "a", key: "language:jp", content: "日漫只看日语原声中字", updatedAt: "2026-11-20T00:00:00Z" },
    ]);
    expect(res.kept).toHaveLength(2);
    expect(res.kept.map((m) => m.key)).toContain("avoid:horror_new");
    expect(res.removedKeys).toEqual(["avoid:horror_old"]);

    const imported = deterministicExtractImportedMemories(`
1. 口味偏好
- 偏爱硬科幻与悬疑推理，喜欢诺兰和维伦纽瓦
2. 明确避雷
- 绝不看血腥恐怖片和跳吓
3. 语言与字幕
- 偏好原声中英双语字幕
4. 观影设备与场景
- 客厅 Apple TV 4K 用 Infuse 看 4K 片源
`);
    expect(imported.length).toBe(4);
    expect(imported.some((e) => e.key.startsWith("taste:"))).toBe(true);
    expect(imported.some((e) => e.key.startsWith("avoid:"))).toBe(true);
    expect(imported.some((e) => e.key.startsWith("language:"))).toBe(true);
    expect(imported.some((e) => e.key.startsWith("device:"))).toBe(true);

    // Leading numbers like 4K / 115 / 2001 must NEVER be stripped as list markers
    const numbered = deterministicExtractImportedMemories(`
- 4K HDR 原盘优先
115 存高码率电影
2001太空漫游这类硬科幻
1. 客厅用 Apple TV 4K
`);
    expect(numbered.map((e) => e.content)).toEqual([
      "4K HDR 原盘优先",
      "115 存高码率电影",
      "2001太空漫游这类硬科幻",
      "客厅用 Apple TV 4K",
    ]);
  });

  it("classifies memory prefixes accurately without mislabeling horror/gore fans or dubbing exclusions as avoid (B2-5)", () => {
    expect(inferMemoryPrefix("喜欢看恐怖片")).toBe("taste");
    expect(inferMemoryPrefix("爱看血腥 cult 片")).toBe("taste");
    expect(inferMemoryPrefix("不看恐怖片")).toBe("avoid");
    expect(inferMemoryPrefix("受不了血腥")).toBe("avoid");
    expect(inferMemoryPrefix("不讨厌恐怖片")).toBe("taste");
    expect(inferMemoryPrefix("并不怕惊悚片")).toBe("taste");
    expect(inferMemoryPrefix("不要国配，要原声中字")).toBe("language");
    expect(inferMemoryPrefix("客厅 Apple TV 看 4K HDR")).toBe("device");
  });
});
