import { loadCueWorkspace } from "./cue-workspace";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import {
  MUSE_COMPACT_TRIGGER_MESSAGES,
  MUSE_COMPACT_TRIGGER_TOKENS,
  MUSE_MIN_RECENT_MESSAGES,
  MUSE_RECENT_WINDOW_MESSAGES,
  buildDeterministicRollingSummary,
  estimateMuseMessageTokens,
  extractPlainTextFromPartsJson,
  forceCompactCueThread,
  maybeCompactMuseThread,
  selectTurnAlignedCutoffIndex,
} from "./compaction";
import { executeCueSegmentRollover } from "./slash-commands";

describe("Muse rolling summary compaction (tokenx + monotonic cursor + turn alignment + singleflight)", () => {
  it("extracts readable text, memory mutations, and native approval outcomes (approved & denied)", () => {
    const text = extractPlainTextFromPartsJson(
      JSON.stringify([
        { type: "text", text: "帮你挑好了" },
        {
          type: "tool-presentMediaChoices",
          state: "output-available",
          output: { question: "今晚看哪部？", choices: [{ title: "星际穿越" }, { title: "降临" }] },
        },
        {
          type: "tool-saveUserMemory",
          state: "output-available",
          output: { saved: true, key: "avoid:horror", content: "绝不看恐怖片" },
        },
        { type: "tool-manageCueFile", state: "output-available", output: { ok: true, path: "MEMORY.md", changeSummary: "已更新 MEMORY.md" } },
        {
          type: "tool-acquireMovie",
          state: "output-denied",
          input: { title: "电锯惊魂" },
          approval: { id: "a1", approved: false, reason: "太血腥不想看" },
        },
      ]),
    );
    expect(text).toContain("帮你挑好了");
    expect(text).toContain("[影伴档案] 已更新 MEMORY.md");
    expect(text).toContain("展示选片卡：今晚看哪部？（《星际穿越》、《降临》）");
    expect(text).toContain("[记住偏好 avoid:horror] 绝不看恐怖片");
    expect(text).toContain("[acquireMovie] 用户拒绝执行《电锯惊魂》（太血腥不想看）");
  });

  it("uses tokenx to estimate CJK tokens accurately (well above naive chars/4)", () => {
    const chineseMsg = {
      partsJson: JSON.stringify([
        { type: "text", text: "我平时非常喜欢硬科幻电影，尤其是诺兰和维伦纽瓦的导演风格，绝不看血腥恐怖片，偏好原声中文字幕。" },
      ]),
    };
    const est = estimateMuseMessageTokens(chineseMsg);
    // 48 Chinese characters -> tokenx estimates ~45-65 tokens + framing (> 40, never naive 12)
    expect(est).toBeGreaterThan(40);
  });

  it("aligns compaction cutoff strictly to a user turn boundary so assistant tool calls are never split", () => {
    const msgs = Array.from({ length: 16 }, (_, idx) => ({
      id: `m_${idx}`,
      accountId: "acct_default",
      // Make messages 7 and 8 consecutive assistant messages (tool turn)
      role: (idx === 8 || idx % 2 === 1 ? "assistant" : "user") as "user" | "assistant",
      partsJson: JSON.stringify([{ type: "text", text: `第 ${idx} 条消息`.repeat(20) }]),
      channel: "web" as const,
      createdAt: new Date(Date.UTC(2026, 10, 30, 0, idx)).toISOString(),
    }));
    const cut = selectTurnAlignedCutoffIndex(msgs, {
      minRecentMessages: 6,
      maxRecentMessages: 10,
      targetRecentTokens: 4500,
    });
    expect(cut).toBeGreaterThan(0);
    expect(msgs[cut]?.role).toBe("user");
  });

  it("preserves leading negative constraints when deterministic fallback trims overlong summaries", () => {
    const summary = buildDeterministicRollingSummary({
      priorSummary: [
        "【明确约束与口味】",
        "- 用户（11-01 20:00）：绝不看恐怖片和血腥片，只看日语原声中字",
        "【早期对话要点】",
        ...Array.from({ length: 10 }, (_, i) => `- 用户（11-0${(i % 9) + 1}）：闲聊记录 ${"很长的普通内容".repeat(20)}`),
      ].join("\n"),
      olderMessages: Array.from({ length: 10 }, (_, idx) => ({
        id: `x_${idx}`,
        accountId: "acct_default",
        role: "user" as const,
        partsJson: JSON.stringify([{ type: "text", text: `普通闲聊记录 ${idx} ` + "无关紧要的话".repeat(25) }]),
        channel: "web" as const,
        createdAt: `2026-11-30T00:${String(idx).padStart(2, "0")}:00.000Z`,
      })),
    });
    expect(summary.length).toBeLessThanOrEqual(1800);
    // Negative constraints MUST survive at the front — NEVER sliced away!
    expect(summary).toContain("绝不看恐怖片和血腥片");
  });

  it("advances monotonic cursor cleanly past >200 messages without cursor loss or duplicate counting", async () => {
    const repo = new InMemoryWorkflowRepository();
    // Seed 230 messages (> old 200 hard limit!)
    const total = 230;
    for (let i = 0; i < total; i += 1) {
      await repo.appendMuseMessage({
        id: `m_${String(i).padStart(4, "0")}`,
        accountId: "acct_default",
        role: i % 2 === 0 ? "user" : "assistant",
        partsJson: JSON.stringify([
          { type: "text", text: i === 0 ? "绝不看恐怖片，喜欢科幻" : `第 ${i} 条对话记录` },
        ]),
        channel: "web",
        createdAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
      });
    }

    const first = await maybeCompactMuseThread({
      repo,
      accountId: "acct_default",
      model: null,
      nowIso: "2026-11-30T02:00:00.000Z",
    });

    expect(first).not.toBeNull();
    expect(first?.compactedThroughCreatedAt).toBeTruthy();
    expect(first!.compactedCount).toBeGreaterThanOrEqual(total - MUSE_RECENT_WINDOW_MESSAGES - 2);
    expect(first?.summary).toContain("绝不看恐怖片");

    // Re-running with no new messages must be a strict no-op (cursor preserved past 200 messages!)
    const second = await maybeCompactMuseThread({ repo, accountId: "acct_default", model: null });
    expect(second?.compactedCount).toBe(first?.compactedCount);
    expect(second?.compactedThroughId).toBe(first?.compactedThroughId);

    // Append 30 more messages (> MUSE_COMPACT_TRIGGER_MESSAGES) -> advances incrementally only by new delta!
    for (let i = total; i < total + 30; i += 1) {
      await repo.appendMuseMessage({
        id: `m_${String(i).padStart(4, "0")}`,
        accountId: "acct_default",
        role: i % 2 === 0 ? "user" : "assistant",
        partsJson: JSON.stringify([{ type: "text", text: `追加对话 ${i}` }]),
        channel: "web",
        createdAt: new Date(Date.UTC(2026, 10, 2, 0, i - total)).toISOString(),
      });
    }

    const third = await maybeCompactMuseThread({ repo, accountId: "acct_default", model: null });
    expect(third!.compactedCount).toBeGreaterThan(first!.compactedCount);
    expect(third!.compactedCount).toBeLessThanOrEqual(total + 30 - MUSE_MIN_RECENT_MESSAGES);
  });

  it("triggers token-budget compaction below message count threshold and deduplicates concurrent singleflight calls", async () => {
    const repo = new InMemoryWorkflowRepository();
    // Only 14 messages (< 24 trigger), but rich Chinese content exceeding MUSE_COMPACT_TRIGGER_TOKENS (12K)
    const bigBlock = "这是一部关于星际探索与时间膨胀的硬科幻电影影评分析，画面极具史诗感与配乐张力。".repeat(30);
    for (let i = 0; i < 14; i += 1) {
      await repo.appendMuseMessage({
        id: `tok_${String(i).padStart(2, "0")}`,
        accountId: "acct_singleflight",
        role: i % 2 === 0 ? "user" : "assistant",
        partsJson: JSON.stringify([{ type: "text", text: bigBlock }]),
        channel: "web",
        createdAt: new Date(Date.UTC(2026, 10, 30, 1, i)).toISOString(),
      });
    }

    const casSpy = vi.spyOn(repo, "compareAndUpsertMuseThread");
    // Fire two concurrent compaction calls for the same account
    const [r1, r2] = await Promise.all([
      maybeCompactMuseThread({
        repo,
        accountId: "acct_singleflight",
        model: null,
        latestPromptTokens: MUSE_COMPACT_TRIGGER_TOKENS + 500,
      }),
      maybeCompactMuseThread({
        repo,
        accountId: "acct_singleflight",
        model: null,
        latestPromptTokens: MUSE_COMPACT_TRIGGER_TOKENS + 500,
      }),
    ]);

    expect(r1).not.toBeNull();
    expect(r1?.compactedCount).toBeGreaterThanOrEqual(6);
    expect(r2?.compactedCount).toBe(r1?.compactedCount);
    // Singleflight + DB-side CAS guarantees only ONE atomic write to `muse_threads`!
    expect(casSpy).toHaveBeenCalledTimes(1);
    expect(MUSE_COMPACT_TRIGGER_MESSAGES).toBeGreaterThan(14);
  });

  it("preserves earliest negative constraints across 2 consecutive deterministic compaction rounds (section header round-trip)", () => {
    const round1 = buildDeterministicRollingSummary({
      priorSummary: "",
      olderMessages: [
        {
          id: "c_0",
          accountId: "acct_r2",
          role: "user",
          partsJson: JSON.stringify([{ type: "text", text: "绝不看恐怖片和血腥片，晚上只看轻松或科幻" }]),
          channel: "web",
          createdAt: "2026-11-28T20:00:00.000Z",
        },
        ...Array.from({ length: 8 }, (_, i) => ({
          id: `a1_${i}`,
          accountId: "acct_r2",
          role: "assistant" as const,
          partsJson: JSON.stringify([{ type: "text", text: `已加入《测试影片A${i}》到后台队列` }]),
          channel: "web" as const,
          createdAt: `2026-11-28T20:0${i + 1}:00.000Z`,
        })),
      ],
    });
    expect(round1).toContain("【明确约束与口味】");
    expect(round1).toContain("【已做决定与执行动作】");
    expect(round1).toContain("绝不看恐怖片和血腥片");

    const round2 = buildDeterministicRollingSummary({
      priorSummary: round1,
      olderMessages: Array.from({ length: 8 }, (_, i) => ({
        id: `a2_${i}`,
        accountId: "acct_r2",
        role: "assistant" as const,
        partsJson: JSON.stringify([{ type: "text", text: `已加入《测试影片B${i}》并自动配字幕` }]),
        channel: "web" as const,
        createdAt: `2026-11-29T20:0${i + 1}:00.000Z`,
      })),
    });

    // Earliest negative constraint MUST survive Round 2 and actions MUST stay under 【已做决定与执行动作】
    expect(round2).toContain("绝不看恐怖片和血腥片");
    const constraintSection = round2.split("【已做决定与执行动作】")[0] ?? "";
    expect(constraintSection).toContain("绝不看恐怖片和血腥片");
    expect(constraintSection).not.toContain("测试影片A0");
    expect(constraintSection).not.toContain("测试影片B0");
  });

  it("keeps LLM compaction local even when old models return memories with a class-based this-bound repo and degrades cleanly on malformed JSON", async () => {
    // Class-based repo wrapper exercising `this`-binding on every method call
    class ThisBoundMuseRepo extends InMemoryWorkflowRepository {
      writes = 0;
      override async compareAndSetAccountSettingsBatch(...args: Parameters<InMemoryWorkflowRepository["compareAndSetAccountSettingsBatch"]>) {
        this.writes++;
        return super.compareAndSetAccountSettingsBatch(...args);
      }
    }

    let replyContent = JSON.stringify({
      memoriesToSave: [
        { key: "avoid:horror", content: "绝不看恐怖和血腥片" },
        { key: "language:jp_sub", content: "动画偏好日语原声中字" },
      ],
      summary: "【明确约束与口味】\n- 绝不看恐怖片，偏好日语原声中字\n【已做决定与执行动作】\n- 已讨论星际穿越",
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl_compact",
            object: "chat.completion",
            created: 1700000000,
            model: "test-compact",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: replyContent },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const baseURL = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
    const model = createOpenAICompatible({ name: "compact-test", baseURL, apiKey: "k" }).chatModel("test-compact");

    try {
      const repo = new ThisBoundMuseRepo();
      for (let i = 0; i < 26; i += 1) {
        await repo.appendMuseMessage({
          id: `llm_${String(i).padStart(2, "0")}`,
          accountId: "acct_llm_flush",
          role: i % 2 === 0 ? "user" : "assistant",
          partsJson: JSON.stringify([
            { type: "text", text: i === 0 ? "我绝不看恐怖片，喜欢日语原声中字" : `聊天内容 ${i}` },
          ]),
          channel: "web",
          createdAt: new Date(Date.UTC(2026, 10, 30, 2, i)).toISOString(),
        });
      }

      const compacted = await maybeCompactMuseThread({
        repo,
        accountId: "acct_llm_flush",
        model,
        nowIso: "2026-11-30T03:00:00.000Z",
      });
      expect(compacted?.summary).toContain("绝不看恐怖片");
      expect(repo.writes).toBe(0);
      const memory = (await loadCueWorkspace(repo, "acct_llm_flush")).find(f => f.path === "MEMORY.md")!;
      expect(memory.content).not.toContain("绝不看恐怖和血腥片");
      expect(memory.content).not.toContain("动画偏好日语原声中字");
      expect(await repo.listUserMemories("acct_llm_flush")).toEqual([]);

      // Malformed JSON starting with `{` must gracefully fall back to deterministic rolling summary
      replyContent = "{ not valid json !!!";
      const repoFallback = new ThisBoundMuseRepo();
      for (let i = 0; i < 26; i += 1) {
        await repoFallback.appendMuseMessage({
          id: `fb_${String(i).padStart(2, "0")}`,
          accountId: "acct_llm_fallback",
          role: i % 2 === 0 ? "user" : "assistant",
          partsJson: JSON.stringify([
            { type: "text", text: i === 0 ? "不要恐怖片，只要高分科幻" : `闲聊 ${i}` },
          ]),
          channel: "web",
          createdAt: new Date(Date.UTC(2026, 10, 30, 4, i)).toISOString(),
        });
      }
      const fallbackRes = await maybeCompactMuseThread({
        repo: repoFallback,
        accountId: "acct_llm_fallback",
        model,
      });
      expect(fallbackRes?.summary).toContain("不要恐怖片");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("never recreates deleted preferences or alters selection defaults from an old conversation", async () => {
    const replyContent = JSON.stringify({
      memoriesToSave: [
        // Content contains "不要" which would infer "avoid", but model explicitly gave valid `taste:` prefix!
        { key: "taste:fast_paced_horror", content: "喜欢快节奏恐怖片，不要拖沓铺垫" },
        // Model gave valid prefix with non-ASCII slug -> preserves `taste:` prefix on hashed fallback
        { key: "taste:恐怖电影", content: "不要太无聊，最爱经典血腥 cult 片" },
        // Model gave NO valid prefix -> falls back to `inferMemoryPrefix` ("language")
        { key: "no_mandarin_dub", content: "不要国配，只看原声中字" },
        { key: "device:test", content: "客厅的播放器" },
      ],
      summary: "【明确约束与口味】\n- 喜欢快节奏恐怖片，不要国配",
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl_prefix",
            object: "chat.completion",
            created: 1732924800,
            model: "test-prefix",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: replyContent },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160 },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const baseURL = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
    const model = createOpenAICompatible({ name: "prefix-test", baseURL, apiKey: "k" }).chatModel("test-prefix");

    try {
      const repo = new InMemoryWorkflowRepository();
      for (let i = 0; i < 26; i += 1) {
        await repo.appendMuseMessage({
          id: `pf_${String(i).padStart(2, "0")}`,
          accountId: "acct_prefix_keep",
          role: i % 2 === 0 ? "user" : "assistant",
          partsJson: JSON.stringify([{ type: "text", text: `对话消息 ${i}` }]),
          channel: "web",
          createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
        });
      }

      const { changeCuePreference, readCuePreferences } = await import("./preferences");
      const id = "acct_prefix_keep";
      const text = "喜欢快节奏恐怖片，不要拖沓铺垫";
      expect((await changeCuePreference(repo, id, { op: "save", kind: "taste", text })).ok).toBe(true);
      const [item] = (await readCuePreferences(repo, id)).preferences;
      expect((await changeCuePreference(repo, id, { op: "forget", id: item!.id, revision: item!.revision })).ok).toBe(true);
      const before = await loadCueWorkspace(repo, id);
      expect((await readCuePreferences(repo, id)).preferences).toEqual([]);
      await maybeCompactMuseThread({
        repo,
        accountId: "acct_prefix_keep",
        model,
        nowIso: "2026-12-02T00:00:00.000Z",
      });

      expect(await loadCueWorkspace(repo, id)).toEqual(before);
      expect((await readCuePreferences(repo, id)).preferences).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("renders file parts as lightweight [图片：filename] and [字幕文件：filename] placeholders without disk reads", () => {
    const partsJson = JSON.stringify([
      {
        type: "file",
        mediaType: "image/webp",
        filename: "gundam-poster.webp",
        url: "/api/muse/attachments/matt_0123456789abcdef01234567",
      },
      {
        type: "file",
        mediaType: "text/x-ssa",
        filename: "Gundam00.S01E01.chs.ass",
        url: "/api/muse/attachments/matt_fedcba9876543210fedcba98",
      },
      {
        type: "text",
        text: "帮我看看这张海报对应的剧集",
      },
    ]);

    const plain = extractPlainTextFromPartsJson(partsJson);
    expect(plain).toContain("[图片：gundam-poster.webp]");
    expect(plain).toContain("[字幕文件：Gundam00.S01E01.chs.ass]");
    expect(plain).toContain("帮我看看这张海报对应的剧集");
    expect(plain).not.toContain("/api/muse/attachments/");

    const tokens = estimateMuseMessageTokens({ partsJson });
    expect(tokens).toBeGreaterThan(15);
    expect(tokens).toBeLessThan(80);
  });

  it("forceCompactCueThread (/compact) folds active-segment messages down to 6 recent messages and isolates archived segments", async () => {
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_force_compact";

    // Segment 1 (archived): 6 messages containing "旧话题机甲动画"
    for (let i = 0; i < 6; i += 1) {
      await repo.appendMuseMessage({
        id: `seg1_${i}`,
        accountId,
        role: i % 2 === 0 ? "user" : "assistant",
        partsJson: JSON.stringify([{ type: "text", text: `旧话题机甲动画 ${i}` }]),
        channel: "web",
        createdAt: new Date(Date.UTC(2026, 11, 3, 1, i)).toISOString(),
      });
    }

    await executeCueSegmentRollover({
      repo,
      accountId,
      nowIso: "2026-12-03T02:00:00.000Z",
    });

    // Segment 2 (active): only 4 messages (<= 6) -> /compact reports no-op
    for (let i = 0; i < 4; i += 1) {
      await repo.appendMuseMessage({
        id: `seg2_${i}`,
        accountId,
        role: i % 2 === 0 ? "user" : "assistant",
        partsJson: JSON.stringify([
          { type: "text", text: i === 0 ? "绝不看恐怖片，今晚想看诺兰科幻" : `新话题回复 ${i}` },
        ]),
        channel: "web",
        createdAt: new Date(Date.UTC(2026, 11, 3, 3, i)).toISOString(),
      });
    }

    const tooFew = await forceCompactCueThread({ repo, accountId, model: null });
    expect(tooFew.compacted).toBe(false);
    expect(tooFew.message).toContain("当前新话题消息较少，无需浓缩");

    // Add 6 more messages in Segment 2 (total 10 in active segment, still well below auto 24 threshold!)
    for (let i = 4; i < 10; i += 1) {
      await repo.appendMuseMessage({
        id: `seg2_${i}`,
        accountId,
        role: i % 2 === 0 ? "user" : "assistant",
        partsJson: JSON.stringify([{ type: "text", text: `新话题后续对话 ${i}` }]),
        channel: "web",
        createdAt: new Date(Date.UTC(2026, 11, 3, 3, i)).toISOString(),
      });
    }

    const forced = await forceCompactCueThread({
      repo,
      accountId,
      model: null,
      nowIso: "2026-12-03T04:00:00.000Z",
    });
    expect(forced.compacted).toBe(true);
    expect(forced.foldedCount).toBe(4);
    expect(forced.remainingCount).toBe(6);
    expect(forced.message).toContain("已将 4 条对话浓缩进摘要");
    expect(forced.thread?.summary).toContain("绝不看恐怖片");
    // Archived Segment 1 text MUST NOT leak into Segment 2's rolling summary
    expect(forced.thread?.summary).not.toContain("旧话题机甲动画");
  });

  it("pages past >400 pre-forget-boundary rows after the cursor instead of stalling compaction", async () => {
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_forget_page";
    // Seed 1 initial cursor message, 420 pre-boundary messages, then 30 post-boundary messages.
    const base = Date.UTC(2026, 11, 1, 0, 0);
    for (let i = 0; i <= 450; i += 1) {
      await repo.appendMuseMessage({
        id: `m_${String(i).padStart(4, "0")}`,
        accountId,
        role: i % 2 === 0 ? "user" : "assistant",
        partsJson: JSON.stringify([
          { type: "text", text: i <= 420 ? `旧消息 ${i} 已被遗忘` : `边界后消息 ${i} 想看诺兰科幻` },
        ]),
        channel: "web",
        createdAt: new Date(base + i * 60_000).toISOString(),
      });
    }
    const cursorIso = new Date(base).toISOString();
    await repo.upsertMuseThread({
      accountId,
      summary: "旧摘要应被遗忘",
      compactedThroughId: "m_0000",
      compactedThroughCreatedAt: cursorIso,
      compactedCount: 1,
      lastPromptTokens: 100,
      updatedAt: cursorIso,
    });
    const forgottenThrough = new Date(base + 420 * 60_000).toISOString();
    await repo.setAccountSetting(
      accountId,
      "cue:ws:index",
      JSON.stringify([{ path: "MEMORY.md", forgottenThrough }]),
    );

    const updated = await maybeCompactMuseThread({
      repo,
      accountId,
      model: null,
      nowIso: new Date(base + 500 * 60_000).toISOString(),
    });
    expect(updated).not.toBeNull();
    expect(updated?.compactedThroughCreatedAt && updated.compactedThroughCreatedAt > forgottenThrough).toBe(true);
    expect(updated?.summary).toContain("边界后消息");
    expect(updated?.summary).not.toContain("已被遗忘");
    expect(updated?.summary).not.toContain("旧摘要应被遗忘");
  });
});
