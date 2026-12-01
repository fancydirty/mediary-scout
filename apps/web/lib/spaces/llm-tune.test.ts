import { describe, expect, it } from "vitest";
import type { LanguageModel } from "ai";
import { buildTonightSpaceSpec, validateAndRepairSpaceSpec, type SpaceDocumentV2 } from "./catalog";
import { tuneSpaceDocumentWithLlm } from "./llm-tune";

function createMockTextModel(replies: string[]): LanguageModel {
  let idx = 0;
  return {
    specificationVersion: "v3",
    provider: "mock",
    modelId: "mock-space-model",
    supportedUrls: {},
    doGenerate: async () => {
      const text = replies[idx] ?? replies[replies.length - 1] ?? "";
      idx += 1;
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 50, text: 50, reasoning: 0 },
        },
        warnings: [],
      };
    },
    doStream: async () => {
      throw new Error("not used in unit test");
    },
  } as unknown as LanguageModel;
}

describe("M3 Space LLM Composer (catalog.prompt + buildUserPrompt + compileSpecStream + 1-shot repair)", () => {
  const baseDoc: SpaceDocumentV2 = {
    version: 2,
    query: { layout: "screening", headline: "今晚片单", note: "默认", filters: {} },
    spec: buildTonightSpaceSpec({ layout: "screening", headline: "今晚片单", note: "默认", filters: {} }),
  };

  it("compiles RFC 6902 JSONL patch stream from LLM on top of currentSpec and preserves valid multi-block composition", async () => {
    const queryReply = JSON.stringify({
      layout: "shelf",
      headline: "科幻补完海报墙",
      note: "按年份降序整理你的硬科幻片库",
      filters: { mediaTypes: ["movie"], onlyUnwatched: true, keywords: ["科幻"], sortBy: "year_desc" },
    });
    const jsonlPatches = [
      '{"op":"replace","path":"/elements/header/props/headline","value":"科幻补完海报墙"}',
      '{"op":"add","path":"/elements/airingRail","value":{"type":"AiringRail","props":{"showWeekStrip":true,"showAiring":true,"showPending":false}}}',
      '{"op":"add","path":"/elements/root/children/-","value":"airingRail"}',
    ].join("\n");

    const model = createMockTextModel([queryReply, jsonlPatches]);
    const res = await tuneSpaceDocumentWithLlm({
      slug: "tonight",
      baseDoc,
      instruction: "改成科幻未看电影并加上追更栏",
      librarySamples: [{ title: "沙丘2", year: 2024, type: "movie", overview: "硬科幻史诗" }],
      model,
    });

    expect(res.source).toBe("llm");
    expect(res.doc.query.headline).toBe("科幻补完海报墙");
    expect(res.doc.spec.elements["header"]?.props?.headline).toBe("科幻补完海报墙");
    expect(res.doc.spec.elements["airingRail"]?.type).toBe("AiringRail");
    expect(validateAndRepairSpaceSpec(res.doc.spec).valid).toBe(true);
  });

  it("triggers bounded 1-shot repair when initial LLM spec has an invalid prop type", async () => {
    const queryReply = JSON.stringify({
      layout: "shelf",
      headline: "修复测试",
      note: "测试自愈",
      filters: {},
    });
    // First spec introduces an invalid prop `columns: 99` on PosterShelf -> fails strict validator!
    const brokenPatch = [
      '{"op":"add","path":"/elements/badShelf","value":{"type":"PosterShelf","props":{"title":"片单","dataset":"matched","columns":99,"limit":12}}}',
      '{"op":"add","path":"/elements/root/children/-","value":"badShelf"}',
    ].join("\n");
    // Repair round fixes columns to 4
    const repairPatch = '{"op":"replace","path":"/elements/badShelf/props/columns","value":4}';

    const model = createMockTextModel([queryReply, brokenPatch, repairPatch]);
    const res = await tuneSpaceDocumentWithLlm({
      slug: "tonight",
      baseDoc,
      instruction: "加一个四列海报墙",
      librarySamples: [],
      model,
    });

    expect(res.source).toBe("llm");
    expect(res.doc.spec.elements["badShelf"]?.props?.columns).toBe(4);
    expect(validateAndRepairSpaceSpec(res.doc.spec).valid).toBe(true);
  });

  it("falls back deterministically when offline/no model while supporting multi-block hints", async () => {
    const res = await tuneSpaceDocumentWithLlm({
      slug: "tonight",
      baseDoc,
      instruction: "只看 2015 年后的未看电影，改成海报墙，再加一个追更栏",
      librarySamples: [],
      model: null,
    });

    expect(res.source).toBe("fallback");
    expect(res.doc.query.layout).toBe("shelf");
    expect(res.doc.query.filters.minYear).toBe(2015);
    expect(res.doc.query.filters.onlyUnwatched).toBe(true);
    expect(res.doc.spec.elements["shelf"]?.type).toBe("PosterShelf");
    expect(res.doc.spec.elements["airingRail"]?.type).toBe("AiringRail");
    expect(validateAndRepairSpaceSpec(res.doc.spec).valid).toBe(true);
  });

  it("applies RFC 7396 JSON Merge Patch cleanly when 0 RFC 6902 patch lines match (closing dead-code bug)", async () => {
    const queryReply = JSON.stringify({
      layout: "screening",
      headline: "深夜科幻放映厅",
      note: "已通过 Merge Patch 更新标题",
      filters: { mediaTypes: ["movie"] },
    });
    const mergePatchReply = JSON.stringify({
      elements: {
        header: {
          props: {
            headline: "深夜科幻放映厅",
            note: "已通过 Merge Patch 更新标题",
          },
        },
      },
    });
    const model = createMockTextModel([queryReply, mergePatchReply]);
    const res = await tuneSpaceDocumentWithLlm({
      slug: "tonight",
      baseDoc,
      instruction: "把标题改成深夜科幻放映厅",
      librarySamples: [],
      model,
    });

    expect(res.source).toBe("llm");
    expect(res.doc.spec.elements["header"]?.props?.headline).toBe("深夜科幻放映厅");
    expect(validateAndRepairSpaceSpec(res.doc.spec).valid).toBe(true);
  });

  it("NEVER reports fake source=llm when LLM returns unparseable prose; retries once then honestly reports partial/fallback with deterministic layout", async () => {
    const queryReply = JSON.stringify({
      layout: "shelf",
      headline: "纯海报墙模式",
      note: "由模型解析出的筛选规则",
      filters: { mediaTypes: ["movie"], onlyUnwatched: true },
    });
    // Both attempt 1 and retry attempt return prose nonsense -> MUST NOT pretend LLM composed the spec!
    const model = createMockTextModel([
      queryReply,
      "抱歉，我暂时无法生成补丁。",
      "还是无法生成补丁。",
    ]);
    const res = await tuneSpaceDocumentWithLlm({
      slug: "tonight",
      baseDoc,
      instruction: "改成未看电影海报墙",
      librarySamples: [],
      model,
    });

    expect(res.source).toBe("partial");
    expect(res.doc.query.layout).toBe("shelf");
    // Deterministic fallback builder honored `layout: "shelf"` instead of leaving stale spotlight!
    expect(res.doc.spec.elements["shelf"]?.type).toBe("PosterShelf");
    expect(res.doc.spec.elements["spotlight"]).toBeUndefined();
  });

  it("preserves user custom SpaceDocument untouched, skips composeSpecWithLlm, and NEVER falls back to deterministic rules when model is present and llmQuery is null", async () => {
    const customDoc: SpaceDocumentV2 = {
      version: 2,
      query: {
        layout: "shelf",
        headline: "我的定制空间",
        note: "精心手工编排的规则",
        filters: { mediaTypes: ["movie"], minYear: 2018 },
      },
      spec: {
        root: "root",
        elements: {
          root: { type: "SpaceStack", props: { direction: "vertical", gap: "lg" }, children: ["header", "airingRail"] },
          header: { type: "SpaceHeader", props: { headline: "我的定制空间", note: "精心手工编排的规则" }, children: [] },
          airingRail: { type: "AiringRail", props: { showWeekStrip: true, showAiring: true, showPending: false }, children: [] },
        },
      },
    };

    let generateCalls = 0;
    const countingBrokenModel: LanguageModel = {
      specificationVersion: "v3",
      provider: "mock",
      modelId: "mock-broken-model",
      supportedUrls: {},
      doGenerate: async () => {
        generateCalls += 1;
        return {
          content: [{ type: "text", text: "不是合法JSON对象" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 10, text: 10, reasoning: 0 },
          },
          warnings: [],
        };
      },
      doStream: async () => {
        throw new Error("not used");
      },
    } as unknown as LanguageModel;

    // Instruction "只看剧集，加一个片源巡检" WOULD match deterministic rules offline,
    // but when a model is configured and fails, it MUST return source="unchanged", NEVER "fallback"!
    const snapshotCopy = structuredClone(customDoc);
    const res = await tuneSpaceDocumentWithLlm({
      slug: "my-custom",
      baseDoc: customDoc,
      instruction: "只看剧集，加一个片源巡检",
      librarySamples: [],
      model: countingBrokenModel,
    });

    expect(generateCalls).toBe(1); // composeSpecWithLlm was NOT called!
    expect(res.source).toBe("unchanged");
    expect(res.source).not.toBe("fallback");
    expect(res.unchanged).toBe(true);
    expect(res.message).toBe("AI 模型这次没能给出可用的调整，已保留当前空间，请稍后重试或换个说法");
    expect(res.doc).toBe(customDoc);
    expect(res.doc).toEqual(snapshotCopy);
    expect(res.doc.query.note).toBe("精心手工编排的规则");
    expect(res.doc.spec.elements["airingRail"]?.type).toBe("AiringRail");
  });

  it("returns unchanged with honest offline negation message when model is absent and instruction negates a positive rule", async () => {
    const res = await tuneSpaceDocumentWithLlm({
      slug: "tonight",
      baseDoc,
      instruction: "不要动画，只看真人剧",
      librarySamples: [],
      model: null,
    });

    expect(res.source).toBe("unchanged");
    expect(res.unchanged).toBe(true);
    expect(res.doc).toBe(baseDoc);
    expect(res.message).toBe("离线模式看不懂带否定的说法，已保留当前空间；配置 AI 模型后可用自然语言精调");

    const excludeHorror = await tuneSpaceDocumentWithLlm({
      slug: "tonight",
      baseDoc,
      instruction: "不要恐怖",
      librarySamples: [],
      model: null,
    });
    expect(excludeHorror.source).toBe("fallback");
    expect(excludeHorror.doc.query.filters.excludeKeywords).toEqual(["恐怖"]);
  });
});
