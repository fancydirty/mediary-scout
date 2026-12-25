import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  FakeResourceProvider,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  runMovieAcquisitionV2AndPersist,
  type MediaTitle,
  type SubtitleProviderConfig,
} from "../src/index.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function toolCallResponse(id: string, toolName: string, input: unknown) {
  return {
    content: [{ type: "tool-call" as const, toolCallId: id, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
    usage: USAGE,
    warnings: [],
  };
}

function stopResponse() {
  return {
    content: [{ type: "text" as const, text: "done" }],
    finishReason: { unified: "stop" as const, raw: "stop" as const },
    usage: USAGE,
    warnings: [],
  };
}

describe("runner-v2 subtitlesRootDir forwarding", () => {
  it("writes Agent transferSubtitle files into the passed subtitlesRootDir instead of MEDIA_TRACK_DATA_DIR/subtitles", async () => {
    const defaultDataDir = await mkdtemp(join(tmpdir(), "mediary-default-data-"));
    const customSubtitlesDir = await mkdtemp(join(tmpdir(), "mediary-custom-subs-"));
    const prevDataDir = process.env.MEDIA_TRACK_DATA_DIR;
    process.env.MEDIA_TRACK_DATA_DIR = defaultDataDir;

    try {
      const repository = new InMemoryWorkflowRepository();
      const movieFileId = "190000000000000001";
      const executor = new FakeStorageExecutor({
        transferOutcomes: {
          snapshot_1_candidate_1: {
            status: "succeeded",
            providerMessage: "ok",
            files: [{
              id: movieFileId,
              providerFileId: movieFileId,
              storageDirectoryId: "",
              name: "Test.Movie.2025.2160p.WEB-DL.mkv",
              sizeBytes: 5_000_000_000,
              episodeCode: null,
            }],
          },
        },
      });
      const provider = new FakeResourceProvider({
        keywordResults: {
          测试电影: [{ title: "Test.Movie.2025.2160p.WEB-DL" }],
        },
      });

      // Use a real connector config with mocked fetchImpl so runner-v2 constructs
      // the localSubtitlePort through localSubtitlePortOption with subtitlesRootDir.
      const subtitleConfig: SubtitleProviderConfig = {
        connectors: [{
          baseUrl: "http://127.0.0.1:7878/connector",
          connectorId: "conn-test",
          configRev: 1,
          accountId: "acct_sub",
          ticketSecret: "test-secret",
          fetchImpl: async (url) => {
            if (String(url).endsWith("/search")) {
              return Response.json({
                status: "ok",
                results: [{ ref: "sub-ref-1", title: "Test Movie 简体中文", lang: "简体中文" }],
              });
            }
            return Response.json({
              filename: "Test.Movie.2025.chs.srt",
              text: "1\n00:00:01,000 --> 00:00:03,000\n你好，这是写入自定义字幕目录的测试对白。\n",
            });
          },
        }],
      };

      let step = 0;
      let subtitleCandidateId: number | undefined;
      const model = new MockLanguageModelV3({
        doGenerate: async ({ prompt }) => {
          step += 1;
          if (step === 1) return toolCallResponse("c1", "viewResourceSnapshot", {});
          if (step === 2) return toolCallResponse("c2", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1" });
          if (step === 3) return toolCallResponse("c3", "moveToTitle", { fileIds: [movieFileId] });
          if (step === 4) return toolCallResponse("c4", "markObtained", { episodes: [{ code: "MOVIE", videoFileIds: [movieFileId] }] });
          if (step === 5) return toolCallResponse("c5", "viewSubtitleSnapshot", {});
          if (step === 6) {
            const match = /\[(3\d{9})\]/.exec(JSON.stringify(prompt));
            subtitleCandidateId = match ? Number(match[1]) : undefined;
            if (!subtitleCandidateId) {
              return toolCallResponse("c6", "discardStaging", {});
            }
            return toolCallResponse("c6", "transferSubtitle", { candidateId: subtitleCandidateId });
          }
          if (step === 7) return toolCallResponse("c7", "discardStaging", {});
          if (step === 8) return toolCallResponse("c8", "finish", {});
          return stopResponse();
        },
      });

      const title: MediaTitle = {
        id: "tmdb_movie_99001",
        tmdbId: 99001,
        type: "movie",
        title: "测试电影",
        originalTitle: "Test Movie",
        year: 2025,
        aliases: [],
        originCountries: ["US"],
      };

      await runMovieAcquisitionV2AndPersist({
        title,
        categoryParentId: "115_movies",
        resourceProvider: provider,
        storage: executor,
        model,
        repository,
        accountId: "acct_sub",
        connectedStorageId: "cs_115",
        workflowRun: { id: "run_sub_root", startedAt: "2026-12-25T00:00:00.000Z", finishedAt: null },
        subtitleConfig,
        subtitlesRootDir: customSubtitlesDir,
      });

      expect(subtitleCandidateId).toBeDefined();
      const rows = await repository.listLocalSubtitles({
        accountId: "acct_sub",
        tmdbId: 99001,
        mediaType: "movie",
      });
      expect(rows).toHaveLength(1);
      // Verify file landed inside customSubtitlesDir, NOT defaultDataDir/subtitles!
      const customEntries = await readdir(customSubtitlesDir);
      expect(customEntries.length).toBeGreaterThan(0);
      const defaultEntries = await readdir(join(defaultDataDir, "subtitles")).catch(() => []);
      expect(defaultEntries).toEqual([]);
    } finally {
      if (prevDataDir === undefined) delete process.env.MEDIA_TRACK_DATA_DIR;
      else process.env.MEDIA_TRACK_DATA_DIR = prevDataDir;
      await rm(defaultDataDir, { recursive: true, force: true });
      await rm(customSubtitlesDir, { recursive: true, force: true });
    }
  });
});
