import { describe, expect, it, vi } from "vitest";
import type { LanguageModel, ModelMessage } from "ai";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import {
  _COMBINED_REVIEW_PROMPT,
  cancelBackgroundReviewForLiveTurn,
  getActiveBackgroundReviewCountForTests,
  shouldRunBackgroundReview,
  startBackgroundReview,
} from "./background-review";
import { loadCueSkills } from "./cue-skills";

describe("background-review (Warm Prefix-Cache Fork + Live Turn Preemption)", () => {
  it("gates triggers accurately: blocks tainted/media/sideThread turns, fires on correction signals or every 4th turn", () => {
    // Tainted / untrusted media / sideThread ALWAYS false even on explicit signal or turn 4
    expect(
      shouldRunBackgroundReview({
        latestUserText: "记住我以后只看双语字幕",
        turnIndex: 4,
        activeTurnWebTainted: true,
        activeTurnHasUntrustedMedia: false,
      }),
    ).toBe(false);
    expect(
      shouldRunBackgroundReview({
        latestUserText: "记住我以后只看双语字幕",
        turnIndex: 4,
        activeTurnWebTainted: false,
        activeTurnHasUntrustedMedia: true,
      }),
    ).toBe(false);
    expect(
      shouldRunBackgroundReview({
        latestUserText: "记住我以后只看双语字幕",
        turnIndex: 4,
        activeTurnWebTainted: false,
        activeTurnHasUntrustedMedia: false,
        sideThread: true,
      }),
    ).toBe(false);

    // Signal match on turn 1 -> true
    expect(
      shouldRunBackgroundReview({
        latestUserText: "别剧透结局，而且我从不看跳吓恐怖片",
        turnIndex: 1,
        activeTurnWebTainted: false,
        activeTurnHasUntrustedMedia: false,
      }),
    ).toBe(true);

    // Ordinary query on turn 1..3 -> false, turn 4 -> true
    expect(
      shouldRunBackgroundReview({
        latestUserText: "帮我查一下沙丘2在不在片库",
        turnIndex: 2,
        activeTurnWebTainted: false,
        activeTurnHasUntrustedMedia: false,
      }),
    ).toBe(false);
    expect(
      shouldRunBackgroundReview({
        latestUserText: "帮我查一下沙丘2在不在片库",
        turnIndex: 4,
        activeTurnWebTainted: false,
        activeTurnHasUntrustedMedia: false,
      }),
    ).toBe(true);
  });

  it("reuses exact systemPrompt + modelMessages prefix, exposes ONLY the 5-tool whitelist (user/tools brain only), and updates skills via view->manage", async () => {
    const repo = new InMemoryWorkflowRepository();
    const exactSystemPrompt = "STATIC_PERSONA_PREFIX\n【手艺书 · 可自我修订】\n...";
    const exactModelMessages: ModelMessage[] = [
      { role: "user", content: "你刚才推荐时把反转说出来了，以后悬疑片连『有反转』都别提！" },
      { role: "assistant", content: "记下了，以后聊悬疑片绝不提任何反转暗示。" },
    ];

    let capturedSystem = "";
    let capturedMessages: ModelMessage[] = [];
    let capturedToolNames: string[] = [];

    const { done } = startBackgroundReview({
      repo,
      accountId: "acct_review",
      model: {} as LanguageModel,
      systemPrompt: exactSystemPrompt,
      modelMessages: exactModelMessages,
      turnIndex: 1,
      generateTextImpl: (async (opts: Record<string, unknown>) => {
        capturedSystem = String(opts.system);
        capturedMessages = opts.messages as ModelMessage[];
        const tools = opts.tools as Record<string, { execute: (args: unknown, ctx: unknown) => Promise<unknown>; inputSchema?: { safeParse?: (v: unknown) => { success: boolean } } }>;
        capturedToolNames = Object.keys(tools).sort();

        // Verify updateBrainDoc schema strictly rejects `soul` and `proactive`
        const docSchema = tools.updateBrainDoc!.inputSchema!;
        expect(docSchema.safeParse!({ doc: "soul", content: "hacked soul content" }).success).toBe(false);
        expect(docSchema.safeParse!({ doc: "proactive", content: "hacked proactive" }).success).toBe(false);
        expect(docSchema.safeParse!({ doc: "user", content: "# 我的观影画像\n- 独自深夜看片" }).success).toBe(true);
        expect(docSchema.safeParse!({ doc: "tools", content: "# 设备备忘\n- 客厅 Apple TV Infuse" }).success).toBe(true);

        // Execute viewCueSkill -> manageCueSkill to refine taste-curation craft
        const viewed = (await tools.viewCueSkill!.execute(
          { slug: "taste-curation" },
          { toolCallId: "tc_1", messages: [] },
        )) as { readToken: string };
        const managed = (await tools.manageCueSkill!.execute(
          {
            slug: "taste-curation",
            op: "patch",
            readToken: viewed.readToken,
            oldString: "**严守零剧透红线**：绝不提前点破关键反转",
            newString: "**严守零剧透红线**：连『有反转』也不暗示，绝不提前点破关键反转",
          },
          { toolCallId: "tc_2", messages: [] },
        )) as { ok: boolean };
        expect(managed.ok).toBe(true);

        return { text: "" } as never;
      }) as never,
    });

    await done;

    // Exact prefix reuse check (90% Prompt Prefix Cache guarantee)
    expect(capturedSystem).toBe(exactSystemPrompt);
    expect(capturedMessages.slice(0, 2)).toEqual(exactModelMessages);
    expect(capturedMessages).toHaveLength(3);
    expect(capturedMessages[2]).toEqual({
      role: "user",
      content: _COMBINED_REVIEW_PROMPT,
    });

    // Strict 5-tool whitelist
    expect(capturedToolNames).toEqual([
      "deleteUserMemory",
      "manageCueSkill",
      "saveUserMemory",
      "updateBrainDoc",
      "viewCueSkill",
    ]);

    const updatedSkills = await loadCueSkills(repo, "acct_review");
    expect(updatedSkills[0]?.content).toContain("连『有反转』也不暗示");
    expect(getActiveBackgroundReviewCountForTests()).toBe(0);
  });

  it("preemptively aborts an in-flight background review immediately when cancelBackgroundReviewForLiveTurn is called", async () => {
    const repo = new InMemoryWorkflowRepository();
    let observedSignal: AbortSignal | undefined;
    let releaseBlockedModel!: () => void;
    const gate = new Promise<void>((r) => {
      releaseBlockedModel = r;
    });

    const handle = startBackgroundReview({
      repo,
      accountId: "acct_preempt",
      model: {} as LanguageModel,
      systemPrompt: "SYS",
      modelMessages: [{ role: "user", content: "记住我不看恐怖片" }],
      turnIndex: 1,
      generateTextImpl: (async (opts: { abortSignal?: AbortSignal }) => {
        observedSignal = opts.abortSignal;
        await gate;
        return { text: "" } as never;
      }) as never,
    });

    expect(getActiveBackgroundReviewCountForTests()).toBe(1);
    expect(handle.signal.aborted).toBe(false);

    // User sends a new live turn -> preempt immediately!
    cancelBackgroundReviewForLiveTurn("acct_preempt");
    expect(handle.signal.aborted).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
    expect(getActiveBackgroundReviewCountForTests()).toBe(0);

    releaseBlockedModel();
    await handle.done;
  });
});
