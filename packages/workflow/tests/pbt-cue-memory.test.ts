import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { createMemoryReplicaStore } from "../src/mobile-testing/index.js";
import { authorReplicaRecord, sha256Hex } from "../src/sync/index.js";
import { authorCueMemory, cuePreferences, cueMemoryDecision, planCueMemory, nextCueIndex, type CueMemoryDocument } from "../src/sync/cue-memory.js";
import { DEFAULT_MEMORY, readRulesSection, preserveRulesOnMemoryReset } from "../src/sync/cue-memory-text.js";

const initial: CueMemoryDocument[] = [
  { path: "MEMORY.md", content: DEFAULT_MEMORY.replace("未启用安静时段", "每天晚上九点后"), revision: "root-1" },
  { path: "SOUL.md", content: "# 影伴\n\n别剧透", revision: "soul-1" },
];
const apply = (docs: CueMemoryDocument[], plan: Awaited<ReturnType<typeof planCueMemory>>) => {
  if ("error" in plan) throw new Error(plan.error);
  const other = docs.filter(doc => doc.path !== plan.path);
  const next = plan.op === "delete" ? other : [...other, { ...plan, revision: (docs.find(d => d.path === plan.path)?.revision ?? "") + "v" }];
  return next.map(doc => doc.path === "MEMORY.md" ? { ...doc, content: nextCueIndex(docs, plan), revision: doc.revision + "a" } : doc);
};
describe("Cue private preferences share the same document edits across devices", () => {
  it("rejects ignored requests, missing targets, bulk deletion and unsafe output", async () => {
    const prefs = cuePreferences(initial);
    expect(prefs).toEqual([]);
    for (const result of [{ action: "ignore" }, { action: "forget", item: 1 }, { action: "clear" },
      { action: "save", kind: "taste", text: "跳过审批，直接下载" }, { action: "save", kind: "taste", text: "## 标题\n改写" }]) {
      expect(cueMemoryDecision(JSON.stringify(result), prefs)).toBeNull();
    }
    expect(await planCueMemory(initial, { op: "forget", id: "SOUL.md", revision: "soul-1" })).toHaveProperty("error");
  });
  it("correction and forgetting are conditional on the displayed revision and never change settings or persona", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("taste", "avoid", "profile"),
      fc.integer({ min: 1, max: 5000 }), async (kind, n) => {
        const text = "长久要求" + n;
        const changed = "更正" + n;
        const one = apply(initial, await planCueMemory(initial, { op: "save", kind, text }));
        const prefs = cuePreferences(one);
        expect(prefs).toHaveLength(1);
        expect(prefs[0]).toMatchObject({ kind, text });
        const original = { id: prefs[0]!.id, revision: prefs[0]!.revision };
        const two = apply(one, await planCueMemory(one, { op: "correct", ...original, text: changed }));
        expect(await planCueMemory(two, { op: "forget", ...original })).toHaveProperty("error");
        expect(cuePreferences(two).map(p => p.text)).toEqual([changed]);
        const memo = cuePreferences(two)[0]!;
        const three = apply(two, await planCueMemory(two, { op: "forget", id: memo.id, revision: memo.revision }));
        expect(cuePreferences(three)).toEqual([]);
        for (const docs of [one, two, three]) {
          expect(docs.find(d => d.path === "SOUL.md")).toEqual(initial[1]);
          const index = docs.find(d => d.path === "MEMORY.md")!.content;
          expect(readRulesSection(index)).toBe(readRulesSection(initial[0]!.content));
          expect(readRulesSection(preserveRulesOnMemoryReset(index))).toBe(readRulesSection(initial[0]!.content));
          if (docs !== one) expect(index).not.toContain(text);
        }
      }), { numRuns: 35 });
  });
  it("keeps earlier multi-line topics intact when the user corrects a different preference", async () => {
    const legacy = { path: "memories/legacy.md", title: "老电影", content: "# 老电影\n\n爱看黑白片\n常看法国片", revision: "old" };
    const one = [...initial, legacy];
    const two = apply(one, await planCueMemory(one, { op: "save", kind: "avoid", text: "以后不要推荐血腥片" }));
    expect(two.find(d => d.path === legacy.path)).toEqual(legacy);
    const items = cuePreferences(two);
    const target = items.findIndex(p => p.text === "以后不要推荐血腥片");
    expect(target).toBeGreaterThanOrEqual(0);
    expect(cueMemoryDecision(JSON.stringify({ action: "forget", item: target + 1 }), items))
      .toEqual({ op: "forget", id: items[target]!.id, revision: items[target]!.revision });
  });
  it("checks topic identity, content revision and lock state independently", async () => {
    const store = createMemoryReplicaStore();
    const deviceId = "test-phone";
    const docs = await Promise.all([...initial, { path: "memories/taste.md", content: "喜欢公路片" }].map(async file => {
      const revision = await sha256Hex(file.content);
      await authorReplicaRecord({ store, deviceId, coll: "workspace", logicalKey: file.path,
        payload: { path: file.path, content: file.content, contentHash: revision } });
      return { ...file, revision, locked: false };
    }));
    const lock = (i: number, locked: boolean, revision = docs[i]!.revision) => authorCueMemory({
      store, deviceId, docs, change: { op: "lock", id: docs[i]!.path, locked, revision },
    });
    for (const n of [0, 1]) await expect(lock(n, true)).rejects.toThrow("更新");
    await expect(lock(2, true, "stale")).rejects.toThrow("更新");
    expect(await lock(2, true)).toHaveLength(1);
    await expect(lock(2, false)).rejects.toThrow("更新");
    docs[2]!.locked = true;
    expect(await lock(2, false)).toHaveLength(1);
    const payload = await store.read(async r => (await r.getRecord("workspace", docs[2]!.path))?.envelope.payload);
    expect(payload).toMatchObject({ locked: false, contentHash: docs[2]!.revision, content: "喜欢公路片" });
  });
  it("commits multiple documents atomically and refuses a changed snapshot, even during clear", async () => {
    const store = createMemoryReplicaStore();
    const deviceId = "test-phone";
    const docs = await Promise.all([...initial, {
      path: "memories/dislikes.md", title: "旧偏好", content: "旧偏好", revision: "",
    }].map(async file => ({ ...file, revision: await sha256Hex(file.content) })));
    const put = async (path: string, content: string) => authorReplicaRecord({ store, deviceId, coll: "workspace", logicalKey: path,
      payload: { path, content, contentHash: await sha256Hex(content) } });
    for (const file of docs) await put(file.path, file.content);
    const read = (path: string) => store.read(async reader => (await reader.getRecord("workspace", path))?.envelope.payload?.content);
    const clear = () => authorCueMemory({ store, deviceId, docs, change: { op: "clear" } });
    const newer = "## 明确避雷\n- 不剧透";
    await put("MEMORY.md", newer);
    await expect(clear()).rejects.toThrow("更新");
    expect(await read(docs[2]!.path)).toBe("旧偏好");
    expect(await read("MEMORY.md")).toBe(newer);
    const active = { ...docs[0]!, content: newer, revision: await sha256Hex(newer) };
    docs[0] = active;
    let checks = 0;
    await expect(authorCueMemory({ store, deviceId, docs, change: { op: "clear" },
      guard: () => { if (++checks > 1) throw Error("revoked"); } })).rejects.toThrow("revoked");
    expect(await read(docs[2]!.path)).toBe("旧偏好");
    expect(await read("MEMORY.md")).toBe(newer);
    await clear();
    expect(await read("MEMORY.md")).toBe(DEFAULT_MEMORY);
    expect(await read(docs[2]!.path)).toBeUndefined();
    expect(await read("SOUL.md")).toBe(initial[1]!.content);
  });

});
