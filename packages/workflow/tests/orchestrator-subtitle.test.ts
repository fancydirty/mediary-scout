import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { runAcquisitionV2 } from "../src/acquisition-v2/orchestrator.js";
import type { ResourceProvider } from "../src/ports.js";
import type { ResourceSnapshot } from "../src/domain.js";
import type { AssrtCandidate, AssrtSubtitleFile } from "../src/subtitle-provider.js";
import type { LocalSubtitleLandingPort } from "../src/local-subtitles.js";
import { FakeStorageExecutor } from "../src/fakes.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function stopModel(): MockLanguageModelV3 {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text" as const, text: "done" }],
      finishReason: { unified: "stop" as const, raw: "stop" as const },
      usage: USAGE,
      warnings: [],
    }),
  });
}

function emptyProvider(): ResourceProvider {
  return {
    search: async ({ keyword }): Promise<ResourceSnapshot> => ({
      id: "snap_empty",
      provider: "pansou",
      keyword,
      candidates: [],
      createdAt: "2026-07-01T00:00:00.000Z",
    }),
  };
}

function spyingAssrtProvider(): {
  provider: { search(k: string): Promise<AssrtCandidate[]>; detail(id: number): Promise<AssrtSubtitleFile[]> };
  state: { searchCalls: number };
} {
  const state = { searchCalls: 0 };
  const provider = {
    search: async (_k: string): Promise<AssrtCandidate[]> => {
      state.searchCalls += 1;
      return [];
    },
    detail: async (_id: number): Promise<AssrtSubtitleFile[]> => [],
  };
  return { provider, state };
}

function noopLocalSubtitlePort(): LocalSubtitleLandingPort {
  return {
    landAssrtFiles: async () => ({
      status: "succeeded",
      landedCount: 0,
      deduplicatedCount: 0,
      skippedCount: 0,
      landedFilenames: [],
      episodes: [],
      savedSubtitles: [],
    }),
  };
}

async function runWithGates(gates: {
  originCountries: string[];
  storageProvider: string;
  assrtToken?: string;
  withLocalPort: boolean;
}): Promise<number> {
  const { provider: assrtProvider, state } = spyingAssrtProvider();
  await runAcquisitionV2({
    provider: emptyProvider(),
    executor: new FakeStorageExecutor({ directories: { staging: [], movie: [] } }),
    model: stopModel(),
    workflowRunId: "run-test",
    target: { kind: "movie", title: "Inception", aliases: [], year: 2010, qualityPreference: "4K" },
    stagingDirectoryId: "staging",
    targetMovieDirectoryId: "movie",
    originCountries: gates.originCountries,
    storageProvider: gates.storageProvider,
    ...(gates.assrtToken === undefined ? {} : { assrtToken: gates.assrtToken }),
    ...(gates.withLocalPort ? { localSubtitlePort: noopLocalSubtitlePort() } : {}),
    assrtProvider,
  });
  return state.searchCalls;
}

describe("runAcquisitionV2 subtitle pre-warming gates (local persistent volume — all 6 drives)", () => {
  it("pre-warms on 115, Quark, UC, Tianyi, 123, and GuangYa when assrtToken + non-CN + localSubtitlePort are present", async () => {
    for (const provider of ["pan115", "quark", "uc", "tianyi", "pan123", "guangya"]) {
      expect(
        await runWithGates({
          originCountries: ["US"],
          storageProvider: provider,
          assrtToken: "fake-token",
          withLocalPort: true,
        }),
      ).toBe(1);
    }
  });

  it("does NOT pre-warm when origin includes CN", async () => {
    expect(
      await runWithGates({ originCountries: ["CN"], storageProvider: "pan115", assrtToken: "fake-token", withLocalPort: true }),
    ).toBe(0);
  });

  it("does NOT pre-warm when assrtToken is undefined", async () => {
    expect(
      await runWithGates({ originCountries: ["US"], storageProvider: "pan115", withLocalPort: true }),
    ).toBe(0);
  });

  it("does NOT pre-warm when localSubtitlePort is absent", async () => {
    expect(
      await runWithGates({ originCountries: ["US"], storageProvider: "quark", assrtToken: "fake-token", withLocalPort: false }),
    ).toBe(0);
  });

  it("does NOT pre-warm when origins include CN alongside others (multi-origin)", async () => {
    expect(
      await runWithGates({ originCountries: ["CN", "US"], storageProvider: "pan115", assrtToken: "fake-token", withLocalPort: true }),
    ).toBe(0);
  });

  it("does NOT pre-warm when origin metadata is missing/empty", async () => {
    expect(
      await runWithGates({ originCountries: [], storageProvider: "pan115", assrtToken: "fake-token", withLocalPort: true }),
    ).toBe(0);
  });
});
