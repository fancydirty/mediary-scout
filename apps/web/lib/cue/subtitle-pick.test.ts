import { describe, expect, it } from "vitest";
import type { LanguageModel } from "ai";
import { rankSubtitleCandidates, type SubtitlePickCandidate } from "./subtitle-pick";

function createMockModel(replyText: string | (() => Promise<string>)): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "mock",
    modelId: "mock-sub-picker",
    supportedUrls: {},
    doGenerate: async () => {
      const text = typeof replyText === "function" ? await replyText() : replyText;
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 80, noCache: 80, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 30, text: 30, reasoning: 0 },
        },
        warnings: [],
      };
    },
    doStream: async () => {
      throw new Error("not used");
    },
  } as unknown as LanguageModel;
}

describe("rankSubtitleCandidates LLM & deterministic subtitle selection (B2-4)", () => {
  const CANDIDATES: SubtitlePickCandidate[] = [
    { id: "sub_rar", title: "Dune.Part.Two.2024.Bilingual.rar", lang: "简英双语", source: "assrt", voteScore: 95 },
    { id: "sub_ts_group", title: "[TSDM字幕组] 沙丘2 繁体特效 ASS.zip", lang: "繁体", source: "assrt", voteScore: 20 },
    { id: "sub_chs", title: "Dune.Part.Two.2024.CHS.srt", lang: "简体", source: "xunlei", voteScore: 15 },
    { id: "sub_bili", title: "沙丘2 中英双语特效 ASS.zip", lang: "中英双语", source: "assrt", voteScore: 15 },
  ];

  it("ranks with LLM, filters non-whitelisted IDs, deduplicates, and caps at 5", async () => {
    const manyCandidates: SubtitlePickCandidate[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `c_${idx + 1}`,
      title: `Candidate ${idx + 1}.ass`,
      lang: "简繁",
      source: "assrt",
    }));
    const model = createMockModel(
      '```json\n{"orderedIds":["c_6","ghost_999","c_6","c_2","c_8","c_1","c_4","c_3"],"rationale":"优先匹配繁中双语特效包"}\n```',
    );

    const res = await rankSubtitleCandidates({
      model,
      title: "沙丘2",
      mediaType: "movie",
      reason: "要繁体特效双语字幕",
      languageMemories: ["偏好 ASS 特效双语字幕"],
      candidates: manyCandidates,
    });

    expect(res.usedLlm).toBe(true);
    expect(res.orderedIds).toEqual(["c_6", "c_2", "c_8", "c_1", "c_4"]);
    expect(res.rationale).toBe("优先匹配繁中双语特效包");
  });

  it("falls back cleanly to deterministic order when LLM returns invalid JSON, empty IDs, or throws", async () => {
    const badJsonModel = createMockModel("对不起，我无法输出 JSON");
    const res1 = await rankSubtitleCandidates({
      model: badJsonModel,
      title: "沙丘2",
      mediaType: "movie",
      languageMemories: [],
      candidates: CANDIDATES,
    });
    expect(res1.usedLlm).toBe(false);
    expect(res1.orderedIds).toEqual(["sub_ts_group", "sub_chs", "sub_bili", "sub_rar"]);

    const allUnknownModel = createMockModel('{"orderedIds":["fake_1","fake_2"]}');
    const res2 = await rankSubtitleCandidates({
      model: allUnknownModel,
      title: "沙丘2",
      mediaType: "movie",
      languageMemories: [],
      candidates: CANDIDATES,
    });
    expect(res2.usedLlm).toBe(false);
    expect(res2.orderedIds).toEqual(["sub_ts_group", "sub_chs", "sub_bili", "sub_rar"]);

    const throwingModel = createMockModel(async () => {
      throw new Error("gateway 502");
    });
    const res3 = await rankSubtitleCandidates({
      model: throwingModel,
      title: "沙丘2",
      mediaType: "movie",
      languageMemories: [],
      candidates: CANDIDATES,
    });
    expect(res3.usedLlm).toBe(false);
    expect(res3.orderedIds).toEqual(["sub_ts_group", "sub_chs", "sub_bili", "sub_rar"]);
  });

  it("orders deterministically without model: .rar/.7z last, voteScore + provider order preserved, ZERO TS/CAM penalty", async () => {
    const list: SubtitlePickCandidate[] = [
      { id: "rar_high", title: "Show.S01.All.7z", lang: "简繁", source: "assrt", voteScore: 100 },
      { id: "ts_subgroup", title: "[TS字幕组] Show S01 [HDTS-rip-tag] TS.ass", lang: "简体", source: "assrt", voteScore: 30 },
      { id: "normal_lower", title: "Show.S01.CHS.zip", lang: "简体", source: "assrt", voteScore: 10 },
      { id: "tie_first", title: "Show.S01.A.srt", lang: "简体", source: "xunlei", voteScore: 10 },
    ];

    const res = await rankSubtitleCandidates({
      model: null,
      title: "Show",
      mediaType: "tv",
      seasonNumber: 1,
      languageMemories: [],
      candidates: list,
    });

    expect(res.usedLlm).toBe(false);
    // `ts_subgroup` has higher voteScore (30 vs 10) and MUST NOT be penalized for containing "TS"/"HDTS";
    // `rar_high` (.7z) is demoted after unpackable archives despite voteScore 100;
    // `normal_lower` precedes `tie_first` by provider original order on equal voteScore 10.
    expect(res.orderedIds).toEqual(["ts_subgroup", "normal_lower", "tie_first", "rar_high"]);
  });
});
