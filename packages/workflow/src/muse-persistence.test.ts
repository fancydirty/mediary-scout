import { describe, expect, it } from "vitest";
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
  });
}

runMusePersistenceSuite("InMemoryWorkflowRepository", () => new InMemoryWorkflowRepository());
runMusePersistenceSuite("SqliteWorkflowRepository", () => createSqliteWorkflowRepository({ path: ":memory:" }));
