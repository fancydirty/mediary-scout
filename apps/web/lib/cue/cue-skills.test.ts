import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import { viewCueFile } from "./cue-workspace";
import {
  CUE_SKILL_SLUGS,
  CUE_SKILL_SPECS,
  MAX_CUE_SKILL_CHARS,
  loadCueSkills,
  manageCueSkill,
  resetCueSkill,
  saveCueSkillFromUser,
  setCueSkillLock,
  viewCueSkill,
} from "./cue-skills";

describe("cue-skills (Living Umbrella Skills)", () => {
  it("loads factory defaults for both built-in skills with zero defeatist rules", async () => {
    const repo = new InMemoryWorkflowRepository();
    const skills = await loadCueSkills(repo, "acct_1");
    expect(skills.map((s) => s.slug)).toEqual([...CUE_SKILL_SLUGS]);
    expect(skills[0]?.title).toBe("选片与策展手艺");
    expect(skills[1]?.title).toBe("选源与字幕手艺");
    expect(skills.every((s) => s.locked === false && s.updatedAt === null)).toBe(true);
    for (const slug of CUE_SKILL_SLUGS) {
      expect(CUE_SKILL_SPECS[slug].defaultContent.length).toBeGreaterThan(100);
    }
  });

  it("enforces read-before-write readToken optimistic concurrency and exact unique patch replacement", async () => {
    const repo = new InMemoryWorkflowRepository();

    // 1. Stale / missing token is rejected
    const stale = await manageCueSkill(repo, "acct_1", {
      slug: "taste-curation",
      op: "patch",
      readToken: "0000000000000000",
      oldString: "严守零剧透红线",
      newString: "严守零剧透与零暗示结局红线",
    });
    expect(stale).toMatchObject({ ok: false, reason: "stale_token" });

    // 2. Read token via viewCueSkill -> valid unique patch succeeds in-place
    const viewed = await viewCueSkill(repo, "acct_1", "taste-curation");
    expect(viewed.readToken).toMatch(/^[a-f0-9]{16}$/);

    // Non-unique oldString ("- ") is rejected so ambiguous edits never corrupt wrong sections
    const nonUnique = await manageCueSkill(repo, "acct_1", {
      slug: "taste-curation",
      op: "patch",
      readToken: viewed.readToken,
      oldString: "- ",
      newString: "* ",
    });
    expect(nonUnique).toMatchObject({ ok: false, reason: "patch_not_unique" });

    // Unique oldString succeeds and rotates readToken
    const patched = await manageCueSkill(
      repo,
      "acct_1",
      {
        slug: "taste-curation",
        op: "patch",
        readToken: viewed.readToken,
        oldString: "**严守零剧透红线**：绝不提前点破关键反转",
        newString: "**严守零剧透红线**：连『最后有反转』这类暗示也一律不说，绝不提前点破关键反转",
      },
      "2026-12-02T12:00:00.000Z",
    );
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    expect(patched.readToken).not.toBe(viewed.readToken);
    expect(patched.skill.content).toContain("连『最后有反转』这类暗示也一律不说");
    expect(patched.skill.updatedAt).toBe("2026-12-02T12:00:00.000Z");
    expect(await viewCueFile(repo, "acct_1", "skills/taste-curation.md")).toMatchObject({ content: patched.skill.content, readToken: patched.readToken });
    expect(await repo.getAccountSetting("acct_1", "cue:skill:taste-curation")).toBeNull();

    // Reusing the old readToken now fails with stale_token!
    const replayOldToken = await manageCueSkill(repo, "acct_1", {
      slug: "taste-curation",
      op: "patch",
      readToken: viewed.readToken,
      oldString: "不背百科简介",
      newString: "绝不背百科简介",
    });
    expect(replayOldToken).toMatchObject({ ok: false, reason: "stale_token" });
  });

  it("enforces lock protection, <=8000 char ceiling, and _DO_NOT_CAPTURE_BLOCK defeatist rejection", async () => {
    const repo = new InMemoryWorkflowRepository();
    const initial = await viewCueSkill(repo, "acct_1", "source-and-subtitles");

    // 1. Defeatist Chinese / English self-handicapping rules are rejected
    for (const badText of [
      "# 选源手艺\n\n- 搜索工具坏了，以后别再调。",
      "# 选源手艺\n\n- Note: this tool is broken and unavailable, skip calling it.",
      "# 选源手艺\n\n- 上次搜索超时失败，所以以后不要再试这个接口了。",
      `${initial.content}\n\n### UPDATE\n追加垃圾流水账`,
    ]) {
      const res = await manageCueSkill(repo, "acct_1", {
        slug: "source-and-subtitles",
        op: "write",
        readToken: initial.readToken,
        content: badText,
      });
      expect(res).toMatchObject({ ok: false, reason: "do_not_capture" });
    }

    // 2. Over 8000 chars is rejected
    const tooLong = await manageCueSkill(repo, "acct_1", {
      slug: "source-and-subtitles",
      op: "write",
      readToken: initial.readToken,
      content: `# 选源手艺\n\n${"偏爱原盘与双语对轴准确的成熟字幕组。".repeat(500)}`,
    });
    expect(tooLong).toMatchObject({ ok: false, reason: "too_long" });
    expect(MAX_CUE_SKILL_CHARS).toBe(8000);

    // 3. Locking blocks both agent manageCueSkill AND user edits/resets until unlocked
    const locked = await setCueSkillLock(repo, "acct_1", "source-and-subtitles", true);
    expect(locked.locked).toBe(true);

    const blockedAgent = await manageCueSkill(repo, "acct_1", {
      slug: "source-and-subtitles",
      op: "write",
      readToken: initial.readToken,
      content: "# 选源与字幕手艺\n\n- 动画优先选诸神双语 ASS 字幕。",
    });
    expect(blockedAgent).toMatchObject({ ok: false, reason: "locked" });

    const blockedUserSave = await saveCueSkillFromUser(
      repo,
      "acct_1",
      "source-and-subtitles",
      "# 选源与字幕手艺\n\n- 动画优先选诸神双语 ASS 字幕。",
    );
    expect(blockedUserSave).toMatchObject({ ok: false, status: 409 });

    const blockedReset = await resetCueSkill(repo, "acct_1", "source-and-subtitles");
    expect(blockedReset).toMatchObject({ ok: false, status: 409 });

    // Unlock -> save succeeds
    await setCueSkillLock(repo, "acct_1", "source-and-subtitles", false);
    const okSave = await saveCueSkillFromUser(
      repo,
      "acct_1",
      "source-and-subtitles",
      "# 选源与字幕手艺\n\n- 动画优先选诸神双语 ASS 字幕，电影优先蓝光原声双语。",
    );
    expect(okSave.ok).toBe(true);
  });
});
