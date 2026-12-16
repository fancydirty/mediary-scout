import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { cueMemoryDecision, cuePreferences, planCueMemory, type CueMemoryDocument } from "../src/sync/cue-memory.js";
import { cueCommitReceipt, cueNotice, undoCueChange, type CueNoticeFacts } from "../src/sync/cue-companion.js";
import { DEFAULT_MEMORY } from "../src/sync/cue-memory-text.js";

const show = { mediaType: "tv", tmdbId: 28, title: "海边", seasonNumber: 2 } as const;
const film = { mediaType: "movie", tmdbId: 28, title: "海边" } as const;
const root: CueMemoryDocument = { path: "MEMORY.md", revision: "root", content: DEFAULT_MEMORY };
const request = (what: string, target = 1, seasonNumber?: number) => cueMemoryDecision(
  JSON.stringify({ action: "notify", condition: what, target, seasonNumber }), [], [show, film],
);
async function save(what: string, target = 1) {
  const change = request(what, target);
  if (change?.op !== "save") throw Error("no change");
  const plan = await planCueMemory([root], change);
  if ("error" in plan) throw Error(plan.error);
  const doc = { ...plan, revision: "r1" };
  const after = cuePreferences([root, doc]);
  const item = after[0]!;
  return { item, change, doc, receipt: cueCommitReceipt([], after, change, "v1")! };
}
const facts: CueNoticeFacts = { ...show, total: 3, aired: 3, watched: false, copies: [1, 2, 3].map(episode => ({ episode, quality: null })) };

describe("explicit Cue requests follow the copy and the exact edition", () => {
  it("does not let model output invent a title, reuse an unrelated season, or turn a movie into a season", () => {
    expect(request("complete", 3)).toBeNull();
    expect(request("complete", 1, 1)).toBeNull();
    expect(request("complete", 2)).toBeNull();
    expect(request("download")).toBeNull();
    expect(request("hd", 2, 3)).toBeNull();
    expect(cueMemoryDecision('{"action":"notify","condition":"complete","target":1}', [], [film])).toBeNull();
  });
  it("only notifies on exact, playable coverage across drives, never a count of copies", async () => {
    const { item, doc } = await save("complete");
    expect(item.text).toContain("第 2 季");
    expect(cueNotice(item, facts)?.title).toBe("海边");
    expect(cueNotice({ ...item, locked: true }, facts)).toBeNull();
    expect(cueNotice(item, { ...facts, copies: [...facts.copies, { episode: 4, quality: null }] })).toBeNull();
    for (const changed of [{ watched: true }, { aired: 2 }, { total: 0 }, { seasonNumber: 1 }, { tmdbId: 29 }, { mediaType: "movie" as const }]) {
      expect(cueNotice(item, { ...facts, ...changed })).toBeNull();
    }
    const [edited] = cuePreferences([root, { ...doc, content: "# 海边\n\n以后再看", revision: "changed" }]);
    expect(cueNotice(edited!, facts)).toBeNull();
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 42 }), fc.nat(), async (total, which) => {
      const gap = which % total + 1;
      const copies = Array.from({ length: total }, (_, i) => ({ episode: i + 1, quality: null }));
      const incomplete = copies.filter(row => row.episode !== gap);
      expect(cueNotice(item, { ...facts, total, aired: total, copies: [...incomplete, ...incomplete] })).toBeNull();
      expect(cueNotice(item, { ...facts, total, aired: total, copies })).toBeTruthy();
    }), { numRuns: 32 });
  });
  it("requires a known resolution for a movie, drops stale notices, and never counts an unrelated TV copy", async () => {
    for (const what of ["hd", "uhd"]) {
      const { item } = await save(what, 2);
      for (const [quality, expected] of [[null, false], ["HDTS", false], ["720P", false], ["1080P", what === "hd"], ["4K", true]] as const) {
        const f = { ...facts, ...film, seasonNumber: 0, copies: [{ episode: 1, quality }] };
        expect(!!cueNotice(item, f)).toBe(expected);
        expect(cueNotice(item, { ...f, watched: true })).toBeNull();
        expect(cueNotice(item, { ...f, copies: [] })).toBeNull();
        expect(cueNotice(item, { ...f, mediaType: "tv" })).toBeNull();
      }
    }
  });
  it("does not revoke a valid receipt for an identical correction", async () => {
    const index = { ...root, content: "## 明确避雷\n- 不看恐怖片" };
    const [pref] = cuePreferences([index]);
    const correction = { op: "correct", id: pref!.id, revision: pref!.revision, text: pref!.text } as const;
    expect(await planCueMemory([index], correction)).toHaveProperty("error");
  });
  it("undo targets only the written revision, and forget never emits a reversible copy", async () => {
    const { item, receipt, doc } = await save("complete");
    expect(undoCueChange(receipt)).toEqual({ op: "forget", id: item.id, revision: item.revision });
    expect(await planCueMemory([root, doc], undoCueChange(receipt))).toMatchObject({ op: "delete", path: item.id });
    expect(cueCommitReceipt([item], [], undoCueChange(receipt), "v3")).toBeNull();
    const a = { ...item, text: "喜欢西部片", id: "index:2", revision: "old" };
    const b = { ...a, text: "喜欢公路片", revision: "new" };
    const correction = { op: "correct", id: a.id, revision: a.revision, text: b.text } as const;
    expect(cueCommitReceipt([a], [a], correction, "v2")).toBeNull();
    expect(undoCueChange(cueCommitReceipt([a], [b], correction, "v2")!))
      .toEqual({ op: "correct", id: b.id, revision: "new", text: a.text });
  });
});
