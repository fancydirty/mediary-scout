import { describe, expect, it } from "vitest";
import {
  PRELOADED_SKILL_SECTIONS,
  readSkillSection,
  skillIndexForAgent,
  SKILL_SECTION_NAMES,
} from "../src/acquisition-v2/skill.js";

describe("subtitle skill section", () => {
  it("is a registered section", () => {
    expect(SKILL_SECTION_NAMES).toContain("subtitle");
  });

  it("readSkillSection('subtitle') returns the local-volume subtitle playbook body", () => {
    const body = readSkillSection("subtitle");
    expect(body).toContain("viewSubtitleSnapshot");
    expect(body).toContain("transferSubtitle");
    expect(body).toMatch(/local|本地/i);
    expect(body).toMatch(/soft|不阻塞|does not block/i); // soft-fail philosophy
  });

  it("both movie and tv skill indexes point at the subtitle section", () => {
    const movie = skillIndexForAgent("movie");
    const tv = skillIndexForAgent("tv");
    expect(movie).toContain("subtitle");
    expect(tv).toContain("subtitle");
  });
});

describe("skillIndexForAgent — On-demand-sections line derives from the single source of truth", () => {
  it("lists every non-preloaded section except the OTHER agent's playbook (cannot drift)", () => {
    for (const agent of ["movie", "tv"] as const) {
      const other = agent === "movie" ? "tv" : "movie";
      const preloaded = PRELOADED_SKILL_SECTIONS[agent];
      const line = skillIndexForAgent(agent)
        .split("\n")
        .find((l) => l.startsWith("On-demand sections:"));
      expect(line).toBeDefined();
      const listed = line!
        .replace("On-demand sections:", "")
        .replace(/\.$/, "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .sort();
      expect(listed).toEqual(
        [...SKILL_SECTION_NAMES].filter((s) => s !== other && !preloaded.includes(s)).sort(),
      );
    }
  });
});
