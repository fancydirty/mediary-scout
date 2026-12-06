import { editWorkspaceFromUser, loadCueWorkspace } from "./cue-workspace";
import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository, MUSE_THREAD_EPOCH_SETTING_KEY } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import { forceCompactCueThread } from "./compaction";
import {
  CUE_SEGMENT_BOUNDARY_SETTING_KEY,
  CUE_SEGMENT_MARKERS_SETTING_KEY,
  CUE_SLASH_COMMANDS,
  MAX_CUE_SEGMENT_MARKERS,
  executeCueSlashCommand,
  filterCueSlashCommands,
  listActiveWindowMuseMessages,
  parseCueSlashCommand,
  readCueSegmentBoundary,
  readCueSegmentMarkers,
  resolveActiveSegmentThreadState,
} from "./slash-commands";

describe("Cue unified slash command registry, parser & non-destructive segment rollover", () => {
  it("parses all 7 canonical slash commands, /reset alias, /new <prompt> combo, and unknown /foo while ignoring paths & URLs", () => {
    expect(CUE_SLASH_COMMANDS.map((c) => c.name)).toEqual([
      "new",
      "compact",
      "memory",
      "skills",
      "status",
      "retry",
      "help",
    ]);

    expect(parseCueSlashCommand("/new")).toMatchObject({
      kind: "known",
      command: "new",
      rawCommand: "new",
      args: "",
    });
    expect(parseCueSlashCommand("  /RESET  ")).toMatchObject({
      kind: "known",
      command: "new",
      rawCommand: "RESET",
      args: "",
    });
    expect(parseCueSlashCommand("/new 今晚推荐一部轻松科幻片")).toMatchObject({
      kind: "known",
      command: "new",
      args: "今晚推荐一部轻松科幻片",
    });
    expect(parseCueSlashCommand("/compact")).toMatchObject({
      kind: "known",
      command: "compact",
      args: "",
    });
    expect(parseCueSlashCommand("/memory 诺兰")).toMatchObject({
      kind: "known",
      command: "memory",
      args: "诺兰",
    });
    expect(parseCueSlashCommand("/skills")).toMatchObject({
      kind: "known",
      command: "skills",
    });
    expect(parseCueSlashCommand("/status")).toMatchObject({
      kind: "known",
      command: "status",
    });
    expect(parseCueSlashCommand("/retry")).toMatchObject({
      kind: "known",
      command: "retry",
    });
    expect(parseCueSlashCommand("/help")).toMatchObject({
      kind: "known",
      command: "help",
    });

    // Unknown single-token /foo command MUST be intercepted rather than leaked to LLM
    expect(parseCueSlashCommand("/foo")).toEqual({
      kind: "unknown",
      command: null,
      rawCommand: "foo",
      args: "",
    });

    // Unix/NAS paths, URLs, numeric prefixes, and bare "/" MUST NOT be misclassified
    expect(parseCueSlashCommand("/mnt/nvme/movie.mkv")).toBeNull();
    expect(parseCueSlashCommand("/mnt/nvme/movie.mkv 帮我看看字幕")).toBeNull();
    expect(parseCueSlashCommand("/Users/demo/Interstellar.srt")).toBeNull();
    expect(parseCueSlashCommand("/115/电影/沙丘2")).toBeNull();
    expect(parseCueSlashCommand("https://example.com/new")).toBeNull();
    expect(parseCueSlashCommand("/")).toBeNull();
    expect(parseCueSlashCommand("普通聊天消息")).toBeNull();
  });

  it("filters CUE_SLASH_COMMANDS by prefix, alias, and Chinese label for composer palette", () => {
    expect(filterCueSlashCommands("/").length).toBe(7);
    expect(filterCueSlashCommands("/ne").map((c) => c.name)).toEqual(["new"]);
    expect(filterCueSlashCommands("/res").map((c) => c.name)).toEqual(["new"]);
    expect(filterCueSlashCommands("/mem").map((c) => c.name)).toEqual(["memory"]);
    expect(filterCueSlashCommands("/手艺").map((c) => c.name)).toEqual(["skills"]);
    // Paths or multi-line / post-arg input hide autocomplete listbox
    expect(filterCueSlashCommands("/mnt/nvme")).toEqual([]);
    expect(filterCueSlashCommands("/new 今晚看什么")).toEqual([]);
    expect(filterCueSlashCommands("/new\nline2")).toEqual([]);
  });

  it("returns a polite instant hint listing all valid commands when an unknown /foo command is executed", async () => {
    const repo = new InMemoryWorkflowRepository();
    const parsed = parseCueSlashCommand("/foo")!;
    const res = await executeCueSlashCommand({
      parsed,
      accountId: "acct_u1",
      repo,
    });
    expect(res.kind).toBe("reply");
    if (res.kind === "reply") {
      expect(res.command).toBeNull();
      for (const valid of ["/new", "/compact", "/memory", "/skills", "/status", "/retry", "/help"]) {
        expect(res.text).toContain(valid);
      }
    }
  });

  it("performs non-destructive /new segment rollover with ZERO SQL deletions while preserving searchMuseMessages across archived segments", async () => {
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_rollover";

    await repo.appendMuseMessage({
      id: "m_seg1_u1",
      accountId,
      role: "user",
      partsJson: JSON.stringify([{ type: "text", text: "推荐一部银翼杀手风格的赛博朋克老片" }]),
      channel: "web",
      createdAt: "2026-12-03T10:00:00.000Z",
    });
    await repo.appendMuseMessage({
      id: "m_seg1_a1",
      accountId,
      role: "assistant",
      partsJson: JSON.stringify([{ type: "text", text: "推荐押井守的《攻壳机动队》（1995）。" }]),
      channel: "web",
      createdAt: "2026-12-03T10:00:05.000Z",
    });
    await repo.upsertMuseThread({
      accountId,
      summary: "【早期对话要点】\n- 用户在找赛博朋克老片",
      compactedThroughId: "m_seg1_u1",
      compactedThroughCreatedAt: "2026-12-03T10:00:00.000Z",
      compactedCount: 4,
      lastPromptTokens: 900,
      updatedAt: "2026-12-03T10:00:05.000Z",
    });
    await repo.setAccountSetting(
      accountId,
      "channel_pending_confirmations",
      JSON.stringify({ c1: { confirmId: "c1", channel: "wechat", externalUserId: "u1" } }),
    );

    let bgCancelled = false;
    const rolloverRes = await executeCueSlashCommand({
      parsed: parseCueSlashCommand("/new")!,
      accountId,
      repo,
      nowIso: "2026-12-03T11:00:00.000Z",
      onCancelBackgroundWork: () => {
        bgCancelled = true;
      },
    });

    expect(bgCancelled).toBe(true);
    expect(rolloverRes.kind).toBe("reply");

    // 1. ZERO rows deleted from muse_messages!
    const allDbRows = await repo.listMuseMessages(accountId, { limit: 50 });
    expect(allDbRows.map((m) => m.id)).toEqual(["m_seg1_u1", "m_seg1_a1"]);

    // 2. Lifelong recall via searchMuseMessages still finds archived segments seamlessly!
    const searchHits = await repo.searchMuseMessages(accountId, "攻壳机动队");
    expect(searchHits.map((h) => h.id)).toEqual(["m_seg1_a1"]);

    // 3. Boundary, markers, thread epoch, and rolling summary reset cleanly
    const boundary = await readCueSegmentBoundary(repo, accountId);
    expect(boundary).toEqual({
      id: "m_seg1_a1",
      createdAt: "2026-12-03T10:00:05.000Z",
      rolledAt: "2026-12-03T11:00:00.000Z",
    });
    const markers = await readCueSegmentMarkers(repo, accountId);
    expect(markers).toEqual([
      {
        afterMessageId: "m_seg1_a1",
        createdAt: "2026-12-03T10:00:05.000Z",
        rolledAt: "2026-12-03T11:00:00.000Z",
      },
    ]);
    expect(await repo.getAccountSetting(accountId, MUSE_THREAD_EPOCH_SETTING_KEY)).toBe("1");
    expect(await repo.getAccountSetting(accountId, "channel_pending_confirmations")).toBe("{}");

    const resetThread = await repo.getMuseThread(accountId);
    expect(resetThread?.summary).toBe("");
    expect(resetThread?.compactedCount).toBe(0);
    expect(resetThread?.compactedThroughId).toBe("m_seg1_a1");

    // 4. Active working window right after rollover is empty
    const { effectiveAfter } = resolveActiveSegmentThreadState(resetThread, boundary);
    const activeEmpty = await listActiveWindowMuseMessages(repo, accountId, {
      after: effectiveAfter,
      maxMessages: 40,
    });
    expect(activeEmpty).toEqual([]);

    // 5. New messages appended after rollover appear in the active window while excluding segment 1
    await repo.appendMuseMessage({
      id: "m_seg2_u1",
      accountId,
      role: "user",
      partsJson: JSON.stringify([{ type: "text", text: "换个话题，适合陪父母看的喜剧有哪些？" }]),
      channel: "web",
      createdAt: "2026-12-03T11:01:00.000Z",
    });
    const activeAfterNewMsg = await listActiveWindowMuseMessages(repo, accountId, {
      after: effectiveAfter,
      maxMessages: 40,
    });
    expect(activeAfterNewMsg.map((m) => m.id)).toEqual(["m_seg2_u1"]);

    // 6. `/new <initial prompt>` performs rollover and returns `new_with_prompt`
    const comboRes = await executeCueSlashCommand({
      parsed: parseCueSlashCommand("/new 帮我查一下沙丘2入库了没")!,
      accountId,
      repo,
      nowIso: "2026-12-03T12:00:00.000Z",
    });
    expect(comboRes).toMatchObject({
      kind: "new_with_prompt",
      command: "new",
      initialPrompt: "帮我查一下沙丘2入库了没",
    });
    const markersAfterCombo = await readCueSegmentMarkers(repo, accountId);
    expect(markersAfterCombo.map((m) => m.afterMessageId)).toEqual(["m_seg1_a1", "m_seg2_u1"]);
  });

  it("caps cue:segment_markers at MAX_CUE_SEGMENT_MARKERS (50) and deduplicates consecutive rollovers on the same message", async () => {
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_cap";

    for (let i = 1; i <= 55; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 3, 0, i)).toISOString();
      await repo.appendMuseMessage({
        id: `msg_${i}`,
        accountId,
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: `turn ${i}` }]),
        channel: "web",
        createdAt: ts,
      });
      await executeCueSlashCommand({
        parsed: parseCueSlashCommand("/new")!,
        accountId,
        repo,
        nowIso: ts,
      });
    }

    // Consecutive /new with no new message updates rolledAt without duplicating msg_55
    await executeCueSlashCommand({
      parsed: parseCueSlashCommand("/reset")!,
      accountId,
      repo,
      nowIso: "2026-12-03T05:00:00.000Z",
    });

    const markers = await readCueSegmentMarkers(repo, accountId);
    expect(markers).toHaveLength(MAX_CUE_SEGMENT_MARKERS);
    expect(markers[0]?.afterMessageId).toBe("msg_6");
    expect(markers[markers.length - 1]).toEqual({
      afterMessageId: "msg_55",
      createdAt: new Date(Date.UTC(2026, 11, 3, 0, 55)).toISOString(),
      rolledAt: "2026-12-03T05:00:00.000Z",
    });
    expect(await repo.getAccountSetting(accountId, CUE_SEGMENT_BOUNDARY_SETTING_KEY)).toContain("msg_55");
    expect(await repo.getAccountSetting(accountId, CUE_SEGMENT_MARKERS_SETTING_KEY)).toBeTruthy();
  });

  it("executes /compact, /memory [query], /skills, /status, /retry, and /help deterministically", async () => {
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_cmds";

    // Seed memories + customized USER.md + customized skill + drives + 10 messages
    await repo.upsertUserMemory({
      id: "mem_1",
      accountId,
      key: "taste:nolan",
      content: "偏爱诺兰与维伦纽瓦的硬科幻电影",
      updatedAt: "2026-12-03T08:00:00.000Z",
    });
    await repo.upsertUserMemory({
      id: "mem_2",
      accountId,
      key: "avoid:horror",
      content: "绝不看血腥恐怖片",
      updatedAt: "2026-12-03T08:01:00.000Z",
    });
    await repo.upsertUserMemory({
      id: "mem_3",
      accountId,
      key: "language:sub",
      content: "优先原声音轨配双语 ASS 字幕",
      updatedAt: "2026-12-03T08:02:00.000Z",
    });
    await repo.setAccountSetting(
      accountId,
      "muse:brain:user",
      JSON.stringify({
        content: "# 我的观影画像\n- 平时喜欢作者电影",
        updatedAt: "2026-12-03T08:05:00.000Z",
      }),
    );
    await repo.setAccountSetting(
      accountId,
      "cue:skill:taste-curation",
      JSON.stringify({
        content: "# 选片与策展手艺\n自定义选片守则内容足够长",
        locked: false,
        updatedAt: "2026-12-03T08:06:00.000Z",
      }),
    );
    await repo.upsertConnectedStorage({
      id: "drv_1",
      accountId,
      provider: "pan115",
      providerUid: "u115",
      label: "115 主力盘",
      payload: {},
      createdAt: "2026-12-03T08:00:00.000Z",
    });
    await repo.upsertConnectedStorage({
      id: "drv_2",
      accountId,
      provider: "quark",
      providerUid: "uquark",
      label: "夸克追番盘",
      payload: {},
      createdAt: "2026-12-03T08:00:00.000Z",
    });
    await repo.setConnectedStorageStatus("drv_2", "frozen", "登录过期", "2026-12-03T08:10:00.000Z");

    for (let i = 0; i < 10; i += 1) {
      await repo.appendMuseMessage({
        id: `c_${i}`,
        accountId,
        role: i % 2 === 0 ? "user" : "assistant",
        partsJson: JSON.stringify([{ type: "text", text: `第 ${i + 1} 条测试对话内容` }]),
        channel: "web",
        createdAt: new Date(Date.UTC(2026, 11, 3, 9, i)).toISOString(),
      });
    }

    // /memory (grouped into 口味偏好 / 避雷边界 / 选源习惯 + USER.md excerpt)
    await editWorkspaceFromUser(repo, accountId, { path: "skills/retrospective.md", op: "create", content: "按年代策展" });
    await editWorkspaceFromUser(repo, accountId, { path: "memories/favorite-directors.md", op: "create", content: "诺兰的剪辑节奏" });
    const workspaceFiles = await loadCueWorkspace(repo, accountId);
    const memAll = await executeCueSlashCommand({
      workspaceFiles,
      parsed: parseCueSlashCommand("/memory")!,
      accountId,
      repo,
    });
    expect(memAll.kind).toBe("reply");
    if (memAll.kind === "reply") {
      expect(memAll.text).toContain("常驻口味");
      expect(memAll.text).toContain("明确避雷");
      expect(memAll.text).toContain("选源、字幕与免打扰规则");
      expect(memAll.text).toContain("MEMORY.md");
      expect(memAll.text).toContain("平时喜欢作者电影");
    }

    // /memory <query> filter
    const memFiltered = await executeCueSlashCommand({
      workspaceFiles,
      parsed: parseCueSlashCommand("/memory 诺兰")!,
      accountId,
      repo,
    });
    if (memFiltered.kind === "reply") {
      expect(memFiltered.text).toContain("诺兰的剪辑节奏");
      expect(memFiltered.text).not.toContain("血腥恐怖片");
    }

    // /skills
    const skillsRes = await executeCueSlashCommand({
      workspaceFiles,
      parsed: parseCueSlashCommand("/skills")!,
      accountId,
      repo,
    });
    if (skillsRes.kind === "reply") {
      expect(skillsRes.text).toContain("retrospective");
      expect(skillsRes.text).toContain("taste-curation");
      expect(skillsRes.text).toContain("自定义 / 影伴沉淀");
      expect(skillsRes.text).toContain("source-and-subtitles");
      expect(skillsRes.text).toContain("内置");
    }

    // /compact via forceCompactCueThread (10 messages > 6 min recent -> folds 4, keeps 6!)
    const compactRes = await executeCueSlashCommand({
      parsed: parseCueSlashCommand("/compact")!,
      accountId,
      repo,
      forceCompact: () => forceCompactCueThread({ repo, accountId, model: null }),
    });
    expect(compactRes.kind).toBe("reply");
    if (compactRes.kind === "reply") {
      expect(compactRes.text).toContain("已将 4 条对话浓缩进摘要");
    }

    // Second /compact immediately with only 6 uncompacted left -> crisp no-op
    const compactNoop = await executeCueSlashCommand({
      parsed: parseCueSlashCommand("/compact")!,
      accountId,
      repo,
      forceCompact: () => forceCompactCueThread({ repo, accountId, model: null }),
    });
    if (compactNoop.kind === "reply") {
      expect(compactNoop.text).toContain("当前新话题消息较少，无需浓缩");
    }

    // /status
    const statusRes = await executeCueSlashCommand({
      workspaceFiles,
      parsed: parseCueSlashCommand("/status")!,
      accountId,
      repo,
      modelLabel: "gpt-5.4",
    });
    if (statusRes.kind === "reply") {
      expect(statusRes.text).toContain("gpt-5.4");
      expect(statusRes.text).toContain("115 主力盘（正常）");
      expect(statusRes.text).toContain("夸克追番盘（凭证已失效）");
      expect(statusRes.text).toContain("当前话题 10 条消息");
      expect(statusRes.text).toContain("已浓缩 4 条更早对话");
      expect(statusRes.text).toContain("2 份记忆档案");
    }

    // /retry when last message is assistant -> explains last turn already succeeded
    const retryDone = await executeCueSlashCommand({
      parsed: parseCueSlashCommand("/retry")!,
      accountId,
      repo,
    });
    expect(retryDone.kind).toBe("retry");
    if (retryDone.kind === "retry") {
      expect(retryDone.hasMissingAssistantReply).toBe(false);
    }

    // Append an unanswered user message -> /retry detects missing assistant reply
    await repo.appendMuseMessage({
      id: "c_unanswered",
      accountId,
      role: "user",
      partsJson: JSON.stringify([{ type: "text", text: "帮我找一下星际穿越" }]),
      channel: "wechat",
      createdAt: "2026-12-03T09:30:00.000Z",
    });
    const retryMissing = await executeCueSlashCommand({
      parsed: parseCueSlashCommand("/retry")!,
      accountId,
      repo,
    });
    if (retryMissing.kind === "retry") {
      expect(retryMissing.hasMissingAssistantReply).toBe(true);
      expect(retryMissing.lastUserMessage?.id).toBe("c_unanswered");
    }

    // /help
    const helpRes = await executeCueSlashCommand({
      parsed: parseCueSlashCommand("/help")!,
      accountId,
      repo,
    });
    if (helpRes.kind === "reply") {
      expect(helpRes.text).toContain("/new");
      expect(helpRes.text).toContain("/reset");
      expect(helpRes.text).toContain("/compact");
      expect(helpRes.text).toContain("/memory");
      expect(helpRes.text).toContain("/skills");
      expect(helpRes.text).toContain("/status");
      expect(helpRes.text).toContain("/retry");
    }
  });
});
