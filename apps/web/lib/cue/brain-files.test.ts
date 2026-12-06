import { loadCueWorkspace } from "./cue-workspace";
import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import {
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
    expect(initial.map((d) => d.id)).toEqual(["soul", "user", "proactive"]);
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

  it("keeps buildMuseSystemPrompt static prefix identical for prompt caching while injecting both current roots", async () => {
    const repo = new InMemoryWorkflowRepository();
    const workspaceFiles = await loadCueWorkspace(repo, "acct_1");
    const promptA = buildMuseSystemPrompt({ workspaceFiles, threadState: null });
    await saveMuseBrainDoc(repo, "acct_1", "soul", "说话极简，像影迷老友。");
    const promptB = buildMuseSystemPrompt({ workspaceFiles: await loadCueWorkspace(repo, "acct_1"), threadState: null });

    const staticMarker = "8. 如果用户在审批卡选择了暂不执行";
    const prefixA = promptA.slice(0, promptA.indexOf(staticMarker) + staticMarker.length);
    const prefixB = promptB.slice(0, promptB.indexOf(staticMarker) + staticMarker.length);
    const dynamicA = promptA.slice(prefixA.length);
    const dynamicB = promptB.slice(prefixB.length);
    expect(prefixA).toBe(prefixB);
    expect(dynamicA).toContain("【影伴性格 (SOUL.md · readToken=");
    expect(dynamicB).toContain("说话极简，像影迷老友。");
    expect(dynamicB).not.toContain("TOOLS.md");
    expect(dynamicB).not.toContain("Infuse");
  });

  it("extracts structured bullets from old exported profiles", () => {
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
