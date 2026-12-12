import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { changeCuePreference, preferenceWriter, readCuePreferences } from "./preferences";
import { clearWorkspaceMemories } from "./cue-workspace";

vi.mock("server-only", () => ({}));

describe("preference decisions", () => {
  it("does not reintroduce forgotten preferences after a delayed result, or apply a result twice", async () => {
    const events = ["aborted", "tainted", "cleared", "changed", "withdrawn", "live"] as const;
    await fc.assert(fc.asyncProperty(fc.constantFrom(...events), fc.constantFrom("avoid", "taste", "profile"),
      fc.integer({ min: 1, max: 5 }), async (event, kind, copies) => {
        const repo = new InMemoryWorkflowRepository();
        const id = "prefs";
        const seed = await changeCuePreference(repo, id, { op: "save", kind: "taste", text: "喜欢西部片" });
        expect(seed.ok).toBe(true);
        const controller = new AbortController();
        let tainted = false;
        const before = await readCuePreferences(repo, id);
        const model = new MockLanguageModelV3({ doGenerate: async (input) => {
          expect(input.tools?.length ?? 0).toBe(0);
          if (event === "cleared") await clearWorkspaceMemories(repo, id, before.revision);
          if (event === "aborted") controller.abort();
          if (event === "tainted") tainted = true;
          if (event === "withdrawn") await repo.clearMuseMessages(id);
          if (event === "changed") await changeCuePreference(repo, id, { op: "save", kind: "avoid", text: "不要剧透" });
          return {
            content: [{ type: "text", text: JSON.stringify({ action: "save", kind, text: "不看血腥片" }) }],
            finishReason: { unified: "stop", raw: undefined }, warnings: [],
            usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          };
        } });
        const run = preferenceWriter(repo, id, { current: "以后不看血腥片", previous: [], model: () => model,
          signal: controller.signal, expectedThreadEpoch: null,
          indexRevision: before.documents.find(d => d.path === "MEMORY.md")!.revision }, () => tainted);
        const replies = await Promise.all(Array.from({ length: copies }, run));
        expect(model.doGenerateCalls).toHaveLength(1);
        expect(replies.every(r => r.ok === (event === "live"))).toBe(true);
        const prefs = (await readCuePreferences(repo, id)).preferences.map(p => p.text).sort();
        expect(prefs).toEqual((event === "cleared" ? [] : event === "live" ? ["不看血腥片", "喜欢西部片"]
          : event === "changed" ? ["不要剧透", "喜欢西部片"] : ["喜欢西部片"]).sort());
      }), { numRuns: 42, seed: 121226 });
  });
});
