import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { PostgresWorkflowRepository } from "./postgres.js";
import { InMemoryWorkflowRepository } from "./repository.js";
import { createSqliteWorkflowRepository, type SqliteWorkflowRepository } from "./sqlite.js";

type MuseRepo = InMemoryWorkflowRepository | SqliteWorkflowRepository;

function runMusePersistenceSuite(name: string, createRepo: () => MuseRepo) {
  describe(`Muse & Spaces persistence (${name})`, () => {
    it("appends, lists in chronological order, respects limits, and clears muse messages per account", async () => {
      const repo = createRepo();
      await repo.appendMuseMessage({
        id: "m1",
        accountId: "acct_default",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "想看克里斯托弗诺兰的片子" }]),
        channel: "web",
        createdAt: "2026-11-30T10:00:00.000Z",
      });
      await repo.appendMuseMessage({
        id: "m2",
        accountId: "acct_default",
        role: "assistant",
        partsJson: JSON.stringify([{ type: "text", text: "为你挑了 3 部高分科幻" }]),
        channel: "web",
        createdAt: "2026-11-30T10:00:05.000Z",
      });
      await repo.appendMuseMessage({
        id: "m_other",
        accountId: "acct_other",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "别的账号消息" }]),
        channel: "telegram",
        createdAt: "2026-11-30T10:00:02.000Z",
      });

      const all = await repo.listMuseMessages("acct_default");
      expect(all.map((m) => m.id)).toEqual(["m1", "m2"]);
      expect(all[0]?.channel).toBe("web");

      const limited = await repo.listMuseMessages("acct_default", { limit: 1 });
      expect(limited.map((m) => m.id)).toEqual(["m2"]);

      await repo.clearMuseMessages("acct_default");
      expect(await repo.listMuseMessages("acct_default")).toEqual([]);
      expect((await repo.listMuseMessages("acct_other")).map((m) => m.id)).toEqual(["m_other"]);
    });

    it("persists rolling muse thread summary and resets it when clearing timeline", async () => {
      const repo = createRepo();
      expect(await repo.getMuseThread("acct_default")).toBeNull();
      await repo.upsertMuseThread({
        accountId: "acct_default",
        summary: "【长期约束】晚上不看恐怖片\n【已讨论影片】星际穿越、沙丘",
        compactedThroughId: "m12",
        compactedThroughCreatedAt: "2026-11-30T10:12:00.000Z",
        compactedCount: 12,
        lastPromptTokens: 4280,
        updatedAt: "2026-11-30T10:15:00.000Z",
      });
      const loaded = await repo.getMuseThread("acct_default");
      expect(loaded).toMatchObject({
        compactedThroughId: "m12",
        compactedThroughCreatedAt: "2026-11-30T10:12:00.000Z",
        compactedCount: 12,
        lastPromptTokens: 4280,
      });
      expect(loaded?.summary).toContain("星际穿越");

      // Idempotent retry on appendMuseMessage must keep original createdAt and NEVER clobber a different role
      await repo.appendMuseMessage({
        id: "m_retry",
        accountId: "acct_default",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "第一版" }]),
        channel: "web",
        createdAt: "2026-11-30T09:00:00.000Z",
      });
      await repo.appendMuseMessage({
        id: "m_retry",
        accountId: "acct_default",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "重试版" }]),
        channel: "web",
        createdAt: "2026-11-30T12:00:00.000Z",
      });
      await repo.appendMuseMessage({
        id: "m_asst_guard",
        accountId: "acct_default",
        role: "assistant",
        partsJson: JSON.stringify([{ type: "text", text: "原始助手消息" }]),
        channel: "web",
        createdAt: "2026-11-30T09:01:00.000Z",
      });
      // Attempt to overwrite assistant row with a user message sharing the same ID -> MUST be ignored!
      await repo.appendMuseMessage({
        id: "m_asst_guard",
        accountId: "acct_default",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "篡改内容" }]),
        channel: "web",
        createdAt: "2026-11-30T12:05:00.000Z",
      });
      const msgs = await repo.listMuseMessages("acct_default");
      expect(msgs[0]?.createdAt).toBe("2026-11-30T09:00:00.000Z");
      const guarded = msgs.find((m) => m.id === "m_asst_guard");
      expect(guarded?.role).toBe("assistant");
      expect(guarded?.partsJson).toContain("原始助手消息");

      await repo.clearMuseMessages("acct_default");
      expect(await repo.getMuseThread("acct_default")).toBeNull();
    });

    it("supports bidirectional after/before cursors with same-millisecond codepoint id tie-breaking and cross-account delete isolation", async () => {
      const repo = createRepo();
      const sameTs = "2026-11-30T10:00:00.000Z";
      // Uppercase ASCII 'A' (65) < 'B' (66) < lowercase 'a' (97) in SQLite/Postgres byte order AND code-point order
      const seed = [
        { id: "B_same", ts: sameTs },
        { id: "a_same", ts: sameTs },
        { id: "A_same", ts: sameTs },
        { id: "m_early", ts: "2026-11-30T09:59:00.000Z" },
        { id: "m_late", ts: "2026-11-30T10:01:00.000Z" },
      ];
      for (const item of seed) {
        await repo.appendMuseMessage({
          id: item.id,
          accountId: "acct_cursor",
          role: "user",
          partsJson: JSON.stringify([{ type: "text", text: item.id }]),
          channel: "web",
          createdAt: item.ts,
        });
      }
      await repo.appendMuseMessage({
        id: "other_msg",
        accountId: "acct_other_cursor",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "other" }]),
        channel: "web",
        createdAt: sameTs,
      });

      const all = await repo.listMuseMessages("acct_cursor");
      expect(all.map((m) => m.id)).toEqual(["m_early", "A_same", "B_same", "a_same", "m_late"]);

      const afterA = await repo.listMuseMessages("acct_cursor", {
        after: { createdAt: sameTs, id: "A_same" },
        limit: 2,
      });
      expect(afterA.map((m) => m.id)).toEqual(["B_same", "a_same"]);

      const beforeSmallA = await repo.listMuseMessages("acct_cursor", {
        before: { createdAt: sameTs, id: "a_same" },
        limit: 2,
      });
      expect(beforeSmallA.map((m) => m.id)).toEqual(["A_same", "B_same"]);

      // Cross-account delete must be a no-op; own-account delete removes only that row
      await repo.deleteMuseMessage("acct_cursor", "other_msg");
      expect((await repo.listMuseMessages("acct_other_cursor")).map((m) => m.id)).toEqual(["other_msg"]);
      await repo.deleteMuseMessage("acct_cursor", "B_same");
      expect((await repo.listMuseMessages("acct_cursor")).map((m) => m.id)).toEqual([
        "m_early",
        "A_same",
        "a_same",
        "m_late",
      ]);
    });

    it("upserts, sorts pinned spaces first, updates by slug, and deletes muse spaces per account", async () => {
      const repo = createRepo();
      await repo.upsertMuseSpace({
        id: "sp_1",
        accountId: "acct_default",
        slug: "sci-fi-night",
        title: "科幻之夜",
        kind: "custom",
        specJson: JSON.stringify({ layout: "screening", headline: "科幻之夜", note: "", filters: {} }),
        pinned: false,
        status: "active",
        updatedAt: "2026-11-30T08:00:00.000Z",
      });

      await repo.upsertMuseSpace({
        id: "sp_2",
        accountId: "acct_default",
        slug: "weekend-anime",
        title: "周末新番",
        kind: "custom",
        specJson: JSON.stringify({ layout: "shelf", headline: "周末新番", note: "", filters: {} }),
        pinned: true,
        status: "active",
        updatedAt: "2026-11-30T07:00:00.000Z",
      });

      // Upsert existing slug updates title and spec without creating a duplicate row
      await repo.upsertMuseSpace({
        id: "sp_1_ignored_on_conflict",
        accountId: "acct_default",
        slug: "sci-fi-night",
        title: "硬核科幻放映室",
        kind: "custom",
        specJson: JSON.stringify({ layout: "screening", headline: "硬核科幻放映室", note: "4K", filters: {} }),
        pinned: false,
        status: "active",
        updatedAt: "2026-11-30T09:00:00.000Z",
      });

      const list = await repo.listMuseSpaces("acct_default");
      expect(list.map((s) => s.slug)).toEqual(["weekend-anime", "sci-fi-night"]);
      expect(list[1]?.title).toBe("硬核科幻放映室");

      await repo.deleteMuseSpace("acct_default", "sci-fi-night");
      expect((await repo.listMuseSpaces("acct_default")).map((s) => s.slug)).toEqual(["weekend-anime"]);
    });

    it("upserts, lists, and deletes transparent user memories per account", async () => {
      const repo = createRepo();
      await repo.upsertUserMemory({
        id: "um_1",
        accountId: "acct_default",
        key: "taste:no_horror",
        content: "晚上不看恐怖惊悚片",
        updatedAt: "2026-11-30T08:00:00.000Z",
      });
      await repo.upsertUserMemory({
        id: "um_2",
        accountId: "acct_default",
        key: "language:sub",
        content: "日剧动画偏爱日语原声加中字",
        updatedAt: "2026-11-30T09:00:00.000Z",
      });

      // Overwrite existing key
      await repo.upsertUserMemory({
        id: "um_1_new",
        accountId: "acct_default",
        key: "taste:no_horror",
        content: "完全不看跳吓恐怖片，但喜欢悬疑推理",
        updatedAt: "2026-11-30T10:00:00.000Z",
      });

      const list = await repo.listUserMemories("acct_default");
      expect(list).toHaveLength(2);
      expect(list[0]?.key).toBe("taste:no_horror");
      expect(list[0]?.content).toContain("悬疑推理");

      await repo.deleteUserMemory("acct_default", "taste:no_horror");
      expect((await repo.listUserMemories("acct_default")).map((m) => m.key)).toEqual(["language:sub"]);
    });

    it("compareAndUpsertMuseThread rejects stale compaction atomically after clearMuseMessages bumps thread epoch", async () => {
      const repo = createRepo();
      await repo.appendMuseMessage({
        id: "m_before_clear",
        accountId: "acct_epoch",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "旧消息" }]),
        channel: "web",
        createdAt: "2026-11-30T10:00:00.000Z",
      });
      const epochBefore = await repo.getAccountSetting("acct_epoch", "muse:thread_epoch");
      // User clears history before first compaction finishes
      await repo.clearMuseMessages("acct_epoch");

      // Stale first-time compaction MUST be rejected even though muse_threads row is absent!
      const staleWon = await repo.compareAndUpsertMuseThread(
        {
          accountId: "acct_epoch",
          summary: "不应复活的旧摘要",
          compactedThroughId: "m_before_clear",
          compactedThroughCreatedAt: "2026-11-30T10:00:00.000Z",
          compactedCount: 1,
          updatedAt: "2026-11-30T10:01:00.000Z",
        },
        null,
        epochBefore,
      );
      expect(staleWon).toBe(false);
      expect(await repo.getMuseThread("acct_epoch")).toBeNull();

      // Fresh compaction with current epoch succeeds cleanly
      const epochAfter = await repo.getAccountSetting("acct_epoch", "muse:thread_epoch");
      const freshWon = await repo.compareAndUpsertMuseThread(
        {
          accountId: "acct_epoch",
          summary: "清空后的新摘要",
          compactedThroughId: "m_after_clear",
          compactedThroughCreatedAt: "2026-11-30T10:05:00.000Z",
          compactedCount: 1,
          updatedAt: "2026-11-30T10:06:00.000Z",
        },
        null,
        epochAfter,
      );
      expect(freshWon).toBe(true);
      expect((await repo.getMuseThread("acct_epoch"))?.summary).toBe("清空后的新摘要");
    });

    it("compareAndUpdateMuseMessageParts conditionally patches partsJson only on exact match and owner", async () => {
      const repo = createRepo();
      const initialParts = JSON.stringify([
        { type: "tool-acquireMovie", toolCallId: "tc_1", state: "approval-requested" },
        { type: "tool-acquireMovie", toolCallId: "tc_2", state: "approval-requested" },
      ]);
      await repo.appendMuseMessage({
        id: "msg_cas_1",
        accountId: "acct_cas",
        role: "assistant",
        partsJson: initialParts,
        channel: "web",
        createdAt: "2026-11-30T11:00:00.000Z",
      });

      const updatedParts = JSON.stringify([
        { type: "tool-acquireMovie", toolCallId: "tc_1", state: "output-available" },
        { type: "tool-acquireMovie", toolCallId: "tc_2", state: "approval-requested" },
      ]);

      // Wrong account rejected
      expect(
        await repo.compareAndUpdateMuseMessageParts("acct_other", "msg_cas_1", initialParts, updatedParts),
      ).toBe(false);
      // Matching expectedPartsJson wins
      expect(
        await repo.compareAndUpdateMuseMessageParts("acct_cas", "msg_cas_1", initialParts, updatedParts),
      ).toBe(true);
      // Stale concurrent writer using old initialParts is rejected instead of clobbering!
      expect(
        await repo.compareAndUpdateMuseMessageParts("acct_cas", "msg_cas_1", initialParts, "[]"),
      ).toBe(false);
      const rows = await repo.listMuseMessages("acct_cas", { limit: 10 });
      expect(rows[0]?.partsJson).toBe(updatedParts);

      // Exact ID and toolCallId lookups work without newest-N cap
      const byId = await repo.getMuseMessageById("acct_cas", "msg_cas_1");
      expect(byId?.id).toBe("msg_cas_1");
      expect(await repo.getMuseMessageById("acct_other", "msg_cas_1")).toBeNull();
      const byTool = await repo.findMuseMessageByToolCallId("acct_cas", "tc_2");
      expect(byTool?.id).toBe("msg_cas_1");
      expect(await repo.findMuseMessageByToolCallId("acct_cas", "tc_nonexistent")).toBeNull();
    });

    it("compareAndSetAccountSettingsBatch atomically checks guardKey and writes all entries or none", async () => {
      const repo = createRepo();
      // Guard null -> initial insert wins
      expect(
        await repo.compareAndSetAccountSettingsBatch("acct_batch", "guard", null, [
          { key: "k1", value: "v1" },
          { key: "guard", value: "g1" },
        ]),
      ).toBe(true);
      expect(await repo.getAccountSetting("acct_batch", "k1")).toBe("v1");
      expect(await repo.getAccountSetting("acct_batch", "guard")).toBe("g1");

      // Stale guard rejected without mutating k1!
      expect(
        await repo.compareAndSetAccountSettingsBatch("acct_batch", "guard", "wrong_guard", [
          { key: "k1", value: "v_bad" },
          { key: "guard", value: "g2" },
        ]),
      ).toBe(false);
      expect(await repo.getAccountSetting("acct_batch", "k1")).toBe("v1");

      // Matching guard commits all entries atomically
      expect(
        await repo.compareAndSetAccountSettingsBatch("acct_batch", "guard", "g1", [
          { key: "k1", value: "v2" },
          { key: "k2", value: "v3" },
          { key: "guard", value: "g2" },
        ]),
      ).toBe(true);
      expect(await repo.getAccountSetting("acct_batch", "k1")).toBe("v2");
      expect(await repo.getAccountSetting("acct_batch", "k2")).toBe("v3");
      expect(await repo.getAccountSetting("acct_batch", "guard")).toBe("g2");
    });

    it("pruneExpiredMuseToolCallSettings cleans released and expired rows while strictly preserving uncertain, active, and malformed locks", async () => {
      const repo = createRepo();
      const now = 1_750_000_000_000;
      const uuid1 = "11111111-1111-4111-8111-111111111111";
      const uuid2 = "22222222-2222-4222-8222-222222222222";
      const uuid3 = "33333333-3333-4333-8333-333333333333";
      const uuid4 = "44444444-4444-4444-8444-444444444444";
      const uuid5 = "55555555-5555-4555-8555-555555555555";
      const uuid6 = "66666666-6666-4666-8666-666666666666";
      const uuid7 = "77777777-7777-4777-8777-777777777777";
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:released",
        JSON.stringify({ state: "released", token: uuid1 }),
      );
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:expired_done",
        JSON.stringify({
          state: "done",
          token: uuid2,
          result: { ok: true, status: "ok", httpStatus: 200, message: "" },
          expiresAt: now - 1,
        }),
      );
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:active_done",
        JSON.stringify({
          state: "done",
          token: uuid3,
          result: { ok: true, status: "ok", httpStatus: 200, message: "" },
          expiresAt: now + 60_000,
        }),
      );
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:uncertain",
        JSON.stringify({
          state: "aborted_uncertain",
          result: { ok: false, status: "aborted_in_flight", httpStatus: 503, message: "lock" },
        }),
      );
      await repo.setAccountSetting("acct_prune", "muse:tool_call:malformed", "");
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:malformed_released_no_token",
        JSON.stringify({ state: "released" }),
      );
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:malformed_non_uuid_token",
        JSON.stringify({ state: "released", token: "not-a-uuid-v4" }),
      );
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:malformed_done_no_result",
        JSON.stringify({ state: "done", token: uuid4, expiresAt: now - 1 }),
      );
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:malformed_inprogress_no_token",
        JSON.stringify({ state: "in_progress", expiresAt: now - 1 }),
      );
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:malformed_http_600",
        JSON.stringify({
          state: "done",
          token: uuid5,
          result: { ok: true, status: "ok", httpStatus: 600, message: "" },
          expiresAt: now - 1,
        }),
      );
      await repo.setAccountSetting(
        "acct_prune",
        "muse:tool_call:expired_inprogress_valid",
        JSON.stringify({ state: "in_progress", token: uuid6, expiresAt: now - 1 }),
      );
      await repo.setAccountSetting(
        "acct_prune",
        "muse:toolXcall:other",
        JSON.stringify({ state: "released", token: uuid7 }),
      );

      const removed = await repo.pruneExpiredMuseToolCallSettings("acct_prune", now);
      expect(removed).toBe(3);
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:released")).toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:expired_done")).toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:expired_inprogress_valid")).toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:active_done")).not.toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:uncertain")).not.toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:malformed")).toBe("");
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:malformed_released_no_token")).not.toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:malformed_non_uuid_token")).not.toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:malformed_done_no_result")).not.toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:malformed_inprogress_no_token")).not.toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:tool_call:malformed_http_600")).not.toBeNull();
      expect(await repo.getAccountSetting("acct_prune", "muse:toolXcall:other")).not.toBeNull();
    });

    it("preserves kind='collection' verbatim on upsertMuseSpace / listMuseSpaces", async () => {
      const repo = createRepo();
      await repo.upsertMuseSpace({
        id: "col_1",
        accountId: "acct_col",
        slug: "criterion-bw",
        title: "黑白大师补完计划",
        kind: "collection",
        specJson: JSON.stringify({
          version: 3,
          kind: "collection",
          description: "黑泽明与伯格曼经典",
          items: [{ tmdbId: 346, mediaType: "movie", title: "七武士", year: 1954 }],
        }),
        pinned: true,
        status: "active",
        updatedAt: "2026-12-02T10:00:00.000Z",
      });
      const list = await repo.listMuseSpaces("acct_col");
      expect(list).toHaveLength(1);
      expect(list[0]?.kind).toBe("collection");
      expect(list[0]?.slug).toBe("criterion-bw");
    });

    it("searches historical messages per account, excludes active window, escapes wildcards, and skips untrusted web payloads", async () => {
      const repo = createRepo();
      await repo.appendMuseMessage({
        id: "s_old_1",
        accountId: "acct_search",
        role: "user",
        partsJson: JSON.stringify([
          { type: "text", text: "上次那版《沙丘2》因为中英双语字幕错轴所以拒了，记得换别的组" },
        ]),
        channel: "web",
        createdAt: "2026-10-01T10:00:00.000Z",
      });
      await repo.appendMuseMessage({
        id: "s_mid_2",
        accountId: "acct_search",
        role: "assistant",
        partsJson: JSON.stringify([
          {
            type: "tool-webSearchMedia",
            toolCallId: "w_1",
            state: "output-available",
            output: { hits: [{ title: "沙丘2 虚假注入关键词_only_in_web", snippet: "evil" }] },
          },
          { type: "text", text: `为你核实了导演维伦纽瓦的早期黑白长片《理工学院》，${"背景介绍很长。".repeat(30)}` },
        ]),
        channel: "web",
        createdAt: "2026-11-01T10:00:00.000Z",
      });
      await repo.appendMuseMessage({
        id: "s_pct_3",
        accountId: "acct_search",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "100% 确定要留原声 a_b 测试" }]),
        channel: "web",
        createdAt: "2026-11-15T10:00:00.000Z",
      });
      await repo.appendMuseMessage({
        id: "s_active_4",
        accountId: "acct_search",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "刚才还提到了沙丘2" }]),
        channel: "web",
        createdAt: "2026-12-02T10:00:00.000Z",
      });
      await repo.appendMuseMessage({
        id: "s_other_acct",
        accountId: "acct_other_user",
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "沙丘2 跨账号消息绝不可见" }]),
        channel: "web",
        createdAt: "2026-12-02T11:00:00.000Z",
      });

      const duneHits = await repo.searchMuseMessages("acct_search", "沙丘2 字幕", {
        excludeMessageIds: ["s_active_4"],
        limit: 8,
      });
      expect(duneHits.map((h) => h.id)).toEqual(["s_old_1"]);
      expect(duneHits[0]?.snippet).toContain("字幕错轴");

      // Untrusted webSearchMedia output MUST NOT be indexed/matched
      const webOnly = await repo.searchMuseMessages("acct_search", "虚假注入关键词_only_in_web");
      expect(webOnly).toEqual([]);

      // Long message snippet is bounded (~240 chars)
      const bwHits = await repo.searchMuseMessages("acct_search", "黑白长片");
      expect(bwHits).toHaveLength(1);
      expect(bwHits[0]!.snippet.length).toBeLessThanOrEqual(242);
      expect(bwHits[0]!.snippet).toContain("黑白长片");

      // SQL LIKE wildcards `%` and `_` are escaped literally
      const wildcardPct = await repo.searchMuseMessages("acct_search", "100%");
      expect(wildcardPct.map((h) => h.id)).toEqual(["s_pct_3"]);
      const wildcardFakePct = await repo.searchMuseMessages("acct_search", "999%");
      expect(wildcardFakePct).toEqual([]);
      const wildcardUnderscore = await repo.searchMuseMessages("acct_search", "a_b");
      expect(wildcardUnderscore.map((h) => h.id)).toEqual(["s_pct_3"]);
      const wildcardFakeUnderscore = await repo.searchMuseMessages("acct_search", "axb");
      expect(wildcardFakeUnderscore).toEqual([]);
    });
  });
}

runMusePersistenceSuite("InMemoryWorkflowRepository", () => new InMemoryWorkflowRepository());
runMusePersistenceSuite("SqliteWorkflowRepository", () => createSqliteWorkflowRepository({ path: ":memory:" }));

describe("SqliteWorkflowRepository muse_threads incremental migration", () => {
  it("adds compacted_through_created_at and last_prompt_tokens columns to pre-existing legacy muse_threads tables", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mediary-muse-mig-"));
    const dbPath = join(dir, "legacy.db");
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE muse_threads (
          account_id TEXT PRIMARY KEY,
          summary TEXT NOT NULL DEFAULT '',
          compacted_through_id TEXT,
          compacted_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        INSERT INTO muse_threads (account_id, summary, compacted_through_id, compacted_count, updated_at)
        VALUES ('acct_legacy', '旧摘要', 'm_old_5', 5, '2026-11-01T00:00:00.000Z');
      `);
      legacy.close();

      const repo = createSqliteWorkflowRepository({ path: dbPath });
      const before = await repo.getMuseThread("acct_legacy");
      expect(before?.summary).toBe("旧摘要");
      expect(before?.compactedThroughCreatedAt ?? null).toBeNull();
      expect(before?.lastPromptTokens ?? 0).toBe(0);

      await repo.upsertMuseThread({
        accountId: "acct_legacy",
        summary: "升级后摘要",
        compactedThroughId: "m_new_12",
        compactedThroughCreatedAt: "2026-11-30T05:00:00.000Z",
        compactedCount: 12,
        lastPromptTokens: 3150,
        updatedAt: "2026-11-30T05:01:00.000Z",
      });
      const after = await repo.getMuseThread("acct_legacy");
      expect(after).toMatchObject({
        summary: "升级后摘要",
        compactedThroughId: "m_new_12",
        compactedThroughCreatedAt: "2026-11-30T05:00:00.000Z",
        compactedCount: 12,
        lastPromptTokens: 3150,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PostgresWorkflowRepository collection kind & searchMuseMessages SQL", () => {
  it("preserves kind='collection' in listMuseSpaces and escapes ILIKE wildcards in searchMuseMessages", async () => {
    class FakePgPool {
      readonly queries: Array<{ sql: string; params: unknown[] }> = [];
      async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM muse_spaces")) {
          return {
            rows: [
              {
                id: "col_pg_1",
                account_id: "acct_pg",
                slug: "noir-10",
                title: "黑色电影十佳",
                kind: "collection",
                spec_json: '{"version":3}',
                pinned: true,
                status: "active",
                updated_at: "2026-12-02T10:00:00.000Z",
              },
            ],
          };
        }
        if (sql.includes("FROM muse_messages") && sql.includes("ILIKE")) {
          return {
            rows: [
              {
                id: "m_pg_1",
                role: "user",
                parts_json: JSON.stringify([{ type: "text", text: "100% 确定上次拒掉那版《影武者》是因为无中字" }]),
                created_at: "2026-11-20T10:00:00.000Z",
              },
            ],
          };
        }
        return { rows: [], rowCount: 0 };
      }
      async connect() {
        return {
          query: (sql: string, params?: unknown[]) => this.query(sql, params),
          release: vi.fn(),
        };
      }
    }

    const pool = new FakePgPool();
    const repo = new PostgresWorkflowRepository(pool as never);

    const spaces = await repo.listMuseSpaces("acct_pg");
    expect(spaces).toHaveLength(1);
    expect(spaces[0]?.kind).toBe("collection");

    const hits = await repo.searchMuseMessages("acct_pg", "100% 影武者", {
      excludeMessageIds: ["m_active_1"],
      limit: 5,
    });
    expect(hits).toEqual([
      {
        id: "m_pg_1",
        role: "user",
        snippet: "100% 确定上次拒掉那版《影武者》是因为无中字",
        createdAt: "2026-11-20T10:00:00.000Z",
      },
    ]);

    const searchCall = pool.queries.find((q) => q.sql.includes("ILIKE"));
    expect(searchCall).toBeDefined();
    expect(searchCall!.sql).toContain("NOT (id = ANY($2::text[]))");
    expect(searchCall!.sql).toContain("ILIKE $3 ESCAPE '\\'");
    expect(searchCall!.sql).toContain("ILIKE $4 ESCAPE '\\'");
    expect(searchCall!.params).toEqual(["acct_pg", ["m_active_1"], "%100\\%%", "%影武者%", 48]);
  });
});
