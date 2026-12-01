import { describe, expect, it } from "vitest";
import {
  PRELOADED_SKILL_SECTIONS,
  buildPreloadedSkillBlock,
  skillIndexForAgent,
  skillSectionBody,
} from "../src/acquisition-v2/skill.js";
import { buildMovieSystemPrompt, buildTvAnimeSystemPrompt } from "../src/acquisition-v2/task-agents.js";

describe("C1-1 skill preload — <skill_manual> pre-injection + on-demand index", () => {
  it("embeds both <skill_manual> sections with landmark sentences in tv and movie prompts", () => {
    const tvPrompt = buildTvAnimeSystemPrompt({});
    expect(tvPrompt).toContain('<skill_manual section="protocol">');
    expect(tvPrompt).toContain('<skill_manual section="tv">');
    expect(tvPrompt.match(/<skill_manual section="[^"]+">/g)).toHaveLength(2);
    expect(tvPrompt).toContain("# Method protocol (read this before you act)");
    expect(tvPrompt).toContain("# TV / anime acquisition playbook");
    // B1's episode binding protocol remains intact inside the preloaded tv manual
    expect(tvPrompt).toContain("markObtained({ episodes })");

    const moviePrompt = buildMovieSystemPrompt({});
    expect(moviePrompt).toContain('<skill_manual section="protocol">');
    expect(moviePrompt).toContain('<skill_manual section="movie">');
    expect(moviePrompt.match(/<skill_manual section="[^"]+">/g)).toHaveLength(2);
    expect(moviePrompt).toContain("# Method protocol (read this before you act)");
    expect(moviePrompt).toContain("# Movie acquisition playbook");
    expect(moviePrompt).toContain('markObtained({ episodes: [{ code: "MOVIE"');
  });

  it("removes the up-front 'before ANY reasoning or tool call, read your skill' mandate", () => {
    expect(buildTvAnimeSystemPrompt({})).not.toContain("before ANY reasoning or tool call, read your skill");
    expect(buildMovieSystemPrompt({})).not.toContain("before ANY reasoning or tool call, read your skill");
    expect(buildPreloadedSkillBlock("tv")).not.toContain("before ANY reasoning or tool call, read your skill");
    expect(buildPreloadedSkillBlock("movie")).not.toContain("before ANY reasoning or tool call, read your skill");
  });

  it("on-demand index omits preloaded sections and tells the agent not to readSkill them again", () => {
    for (const agent of ["movie", "tv"] as const) {
      const index = skillIndexForAgent(agent);
      expect(index).toMatch(/do NOT call readSkill/i);
      const onDemandLine = index.split("\n").find((line) => line.startsWith("On-demand sections:"));
      expect(onDemandLine).toBeDefined();
      const listed = onDemandLine!
        .replace("On-demand sections:", "")
        .replace(/\.$/, "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const preloaded of PRELOADED_SKILL_SECTIONS[agent]) {
        expect(listed).not.toContain(preloaded);
      }
      expect(listed).toEqual(
        expect.arrayContaining(["search", "dead-links-black-box", "dedup", "subtitle", "mistakes"]),
      );
    }
  });

  it("renders multi-drive allocation block (`## 你手上有这几块盘`) ONCE in multi-drive prompts (no duplication from skillSectionBody)", () => {
    expect(skillSectionBody("protocol")).not.toContain("## 你手上有这几块盘");
    const drives = [
      {
        storageId: "cs_115",
        provider: "pan115",
        label: "115 网盘",
        space: { totalBytes: 10 * 1024 ** 4, usedBytes: 2 * 1024 ** 4 },
      },
      {
        storageId: "cs_quark",
        provider: "quark",
        label: "夸克网盘",
        space: { totalBytes: 6 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
      },
    ];
    for (const prompt of [buildTvAnimeSystemPrompt({ drives }), buildMovieSystemPrompt({ drives })]) {
      const occurrences = prompt.split("## 你手上有这几块盘").length - 1;
      expect(occurrences).toBe(1);
    }
  });

  it("staging recovery prompt omits preloaded <skill_manual> blocks", () => {
    const recovery = buildTvAnimeSystemPrompt({ stagingRecovery: true });
    expect(recovery).not.toContain("<skill_manual");
    expect(recovery).not.toContain("On-demand sections:");
  });
});
