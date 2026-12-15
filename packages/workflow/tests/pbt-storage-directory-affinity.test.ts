import { MockLanguageModelV3 } from "ai/test";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createEpisodeStates,
  movieAnchorSeason,
  type MediaTitle,
  type ResourceSnapshot,
  type TrackedSeason,
} from "../src/domain.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import type { AcquisitionDriveContext, ResourceProvider } from "../src/ports.js";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import {
  runMovieAcquisitionV2AndPersist,
  runReplaceRequestV2AndPersist,
  runSeriesInitializationV2AndPersist,
  runType2InitializationV2AndPersist,
  runType3MonitoringV2AndPersist,
} from "../src/runner-v2.js";

const runs = { numRuns: 100, seed: 0x3520 };
const NOW = "2026-11-20T08:00:00.000Z";
const fixedNow = () => NOW;
const ACCOUNT = "acct_default";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

const toolCall = (name: string, input: unknown, idx: number) => ({
  content: [{ type: "tool-call" as const, toolCallId: `c_${idx}`, toolName: name, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
  usage: USAGE,
  warnings: [],
});

const stopTurn = () => ({
  content: [{ type: "text" as const, text: "done" }],
  finishReason: { unified: "stop" as const, raw: "stop" as const },
  usage: USAGE,
  warnings: [],
});

interface DriveSpec {
  readonly id: "cs_115" | "cs_quark" | "cs_uc" | "cs_123";
  readonly provider: "pan115" | "quark" | "uc" | "pan123";
  readonly label: string;
  readonly candidateType: "115" | "quark" | "uc" | "123";
  readonly shareUrl: string;
}

const DRIVE_CATALOG: readonly DriveSpec[] = [
  { id: "cs_115", provider: "pan115", label: "115网盘", candidateType: "115", shareUrl: "https://115.com/s/sw3abc12345" },
  { id: "cs_quark", provider: "quark", label: "夸克网盘", candidateType: "quark", shareUrl: "https://pan.quark.cn/s/abcdef123456" },
  { id: "cs_uc", provider: "uc", label: "UC网盘", candidateType: "uc", shareUrl: "https://drive.uc.cn/s/abcdef123456" },
  { id: "cs_123", provider: "pan123", label: "123云盘", candidateType: "123", shareUrl: "https://www.123pan.com/s/AbCd-EfGh" },
];

const movieTitle: MediaTitle = {
  id: "tmdb_movie_27205",
  tmdbId: 27205,
  type: "movie",
  title: "盗梦空间",
  originalTitle: "Inception",
  year: 2010,
  aliases: ["Inception"],
};

const tvTitle: MediaTitle = {
  id: "tmdb_tv_100",
  tmdbId: 100,
  type: "tv",
  title: "示例剧",
  originalTitle: "Example Show",
  year: 2024,
  aliases: ["Example Show"],
};

function makeDriveContext(spec: DriveSpec, executor: FakeStorageExecutor): AcquisitionDriveContext {
  const prefix = `root_${spec.id}`;
  return {
    storageId: spec.id,
    provider: spec.provider,
    label: spec.label,
    storage: executor,
    parents: { tv: `${prefix}_tv`, anime: `${prefix}_anime`, movies: `${prefix}_movies` },
    space: { totalBytes: 10 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
  };
}

function assertStrictlyOwnDirectory(
  actualDirId: string,
  ownDriveId: string,
  touchedOwnDirId: string | undefined,
  priorOwnDirId: string | undefined,
) {
  for (const other of DRIVE_CATALOG) {
    if (other.id === ownDriveId) continue;
    expect(actualDirId.startsWith(`root_${other.id}_`)).toBe(false);
    expect(actualDirId.startsWith(`prior_${other.id}_`)).toBe(false);
  }
  if (touchedOwnDirId && touchedOwnDirId.length > 0) {
    expect(actualDirId).toBe(touchedOwnDirId);
    expect(actualDirId.startsWith(`root_${ownDriveId}_`)).toBe(true);
  } else {
    expect(actualDirId).toBe(priorOwnDirId && priorOwnDirId.length > 0 ? priorOwnDirId : "");
  }
}

describe("pbt: runner-v2 per-drive storageDirectoryId affinity", () => {
  it("movie multi-drive & single-drive runs never leak another drive's storageDirectoryId onto primary or secondary records", async () => {
    const scenarioArb = fc
      .shuffledSubarray([...DRIVE_CATALOG], { minLength: 2, maxLength: 4 })
      .chain((specs) =>
        fc.record({
          specs: fc.constant(specs),
          singleDrive: fc.boolean(),
          isReplace: fc.boolean(),
          primaryIdx: fc.integer({ min: 0, max: specs.length - 1 }),
          landingChoice: fc.integer({ min: -1, max: specs.length - 1 }),
          failedProbeIdx: fc.option(fc.integer({ min: 0, max: specs.length - 1 }), { nil: undefined }),
          priorDirs: fc.array(fc.constantFrom<"none" | "empty" | "own">("none", "empty", "own"), {
            minLength: specs.length,
            maxLength: specs.length,
          }),
          useBoundMark: fc.boolean(),
        }),
      );

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (sc) => {
        const repository = new InMemoryWorkflowRepository();
        const primarySpec = sc.specs[sc.primaryIdx]!;
        const anchor = movieAnchorSeason({ titleId: movieTitle.id, qualityPreference: "4K", storageDirectoryId: "" });

        if (sc.singleDrive) {
          const fileId = `file_${primarySpec.id}_mov`;
          const executor = new FakeStorageExecutor({
            transferOutcomes: {
              cand_mov: {
                status: "succeeded",
                providerMessage: "ok",
                files: [{ id: fileId, providerFileId: fileId, storageDirectoryId: "", name: "Inception.2010.2160p.mkv", sizeBytes: 5_000_000_000, episodeCode: null }],
              },
            },
          });
          const provider: ResourceProvider = {
            search: async ({ keyword }): Promise<ResourceSnapshot> => ({
              id: "snap_single",
              provider: "pansou",
              keyword,
              createdAt: NOW,
              candidates: sc.landingChoice >= 0
                ? [{ id: "cand_mov", snapshotId: "snap_single", index: 0, title: "盗梦空间 2010 4K 中字", type: "115", source: "pansou", providerPayload: { url: primarySpec.shareUrl } }]
                : [],
            }),
          };
          let step = 0;
          const model = new MockLanguageModelV3({
            doGenerate: async () => {
              step += 1;
              if (sc.landingChoice < 0) {
                if (step === 1) return toolCall("viewResourceSnapshot", {}, step);
                if (step === 2) return toolCall("reportNoCoverage", { reason: "none" }, step);
                return stopTurn();
              }
              if (step === 1) return toolCall("viewResourceSnapshot", {}, step);
              if (step === 2) return toolCall("transferCandidate", { snapshotId: "s1", candidateId: "s1-1" }, step);
              if (step === 3) {
                return sc.useBoundMark
                  ? toolCall("markObtained", { episodes: [{ code: "MOVIE", videoFileIds: [fileId] }] }, step)
                  : toolCall("markObtained", { codes: ["MOVIE"] }, step);
              }
              if (step === 4) return toolCall("finish", {}, step);
              return stopTurn();
            },
          });
          await runMovieAcquisitionV2AndPersist({
            title: movieTitle,
            categoryParentId: `root_${primarySpec.id}_movies`,
            resourceProvider: provider,
            storage: executor,
            model,
            repository,
            accountId: ACCOUNT,
            connectedStorageId: primarySpec.id,
            agentMemory: false,
            workflowRun: { id: "run_mov_single", startedAt: NOW, finishedAt: null },
            now: fixedNow,
          });
          const state = await repository.getTrackedSeasonState(anchor.id, { accountId: ACCOUNT, connectedStorageId: primarySpec.id });
          expect(state?.season.storageDirectoryId.startsWith(`root_${primarySpec.id}_movies_`)).toBe(true);
          expect(state?.episodes[0]?.obtained).toBe(sc.landingChoice >= 0);
          return;
        }

        const priorDirByDrive = new Map<string, string>();
        for (const [idx, spec] of sc.specs.entries()) {
          const mode = sc.priorDirs[idx]!;
          const mustSeedPrimaryReplace = sc.isReplace && spec.id === primarySpec.id;
          if (mode === "none" && !mustSeedPrimaryReplace) continue;
          const dir = mode === "own" || (mustSeedPrimaryReplace && mode === "none") ? `prior_${spec.id}_movie` : "";
          priorDirByDrive.set(spec.id, dir);
          const seededEps = createEpisodeStates({ trackedSeasonId: anchor.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 }).map((ep) =>
            mustSeedPrimaryReplace ? { ...ep, obtained: true, verifiedFileIds: [`old_${spec.id}`] } : ep,
          );
          await repository.saveWorkflowRunSnapshot({
            accountId: ACCOUNT,
            connectedStorageId: spec.id,
            title: movieTitle,
            season: { ...anchor, storageDirectoryId: dir },
            workflowRun: {
              id: `seed_mov_${spec.id}`,
              kind: "movie_init",
              status: mustSeedPrimaryReplace ? "succeeded" : "no_coverage",
              trackedSeasonId: anchor.id,
              startedAt: "2026-11-01T00:00:00.000Z",
              finishedAt: "2026-11-01T00:01:00.000Z",
              auditEvents: [],
            },
            episodes: seededEps,
            resourceSnapshots: [],
            decisions: [],
            transferAttempts: [],
            notifications: [],
          });
        }

        const landingSpec = sc.landingChoice >= 0 ? sc.specs[sc.landingChoice]! : undefined;
        const probeSpec =
          sc.failedProbeIdx !== undefined && sc.specs[sc.failedProbeIdx]?.id !== landingSpec?.id
            ? sc.specs[sc.failedProbeIdx]
            : undefined;

        const drives: AcquisitionDriveContext[] = sc.specs.map((spec) => {
          const fileId = `mov_${spec.id}`;
          const exec = new FakeStorageExecutor({
            transferOutcomes: {
              [`cand_ok_${spec.id}`]: {
                status: "succeeded",
                providerMessage: "ok",
                files: [{ id: fileId, providerFileId: fileId, storageDirectoryId: "", name: "Inception.2010.2160p.mkv", sizeBytes: 4_000_000_000, episodeCode: null }],
              },
              [`cand_fail_${spec.id}`]: {
                status: "failed",
                providerMessage: "dead share",
                files: [],
              },
            },
          });
          return makeDriveContext(spec, exec);
        });

        const candidates = [
          ...(probeSpec
            ? [{ id: `cand_fail_${probeSpec.id}`, snapshotId: "snap_m", index: 0, title: "盗梦空间 2010 失效源", type: probeSpec.candidateType, source: "pansou", providerPayload: { url: probeSpec.shareUrl } }]
            : []),
          ...(landingSpec
            ? [{ id: `cand_ok_${landingSpec.id}`, snapshotId: "snap_m", index: probeSpec ? 1 : 0, title: "盗梦空间 2010 4K 中字", type: landingSpec.candidateType, source: "pansou", providerPayload: { url: landingSpec.shareUrl } }]
            : []),
        ];
        const provider: ResourceProvider = {
          search: async ({ keyword }): Promise<ResourceSnapshot> => ({
            id: "snap_m",
            provider: "pansou",
            keyword,
            createdAt: NOW,
            candidates,
          }),
        };

        const actions: Array<{ name: string; input: unknown }> = [{ name: "viewResourceSnapshot", input: {} }];
        if (probeSpec) {
          actions.push({ name: "transferCandidate", input: { snapshotId: "s1", candidateId: "s1-1", storageId: probeSpec.id } });
        }
        if (landingSpec) {
          const candAlias = probeSpec ? "s1-2" : "s1-1";
          const scopedFile = `${landingSpec.id}::mov_${landingSpec.id}`;
          actions.push({ name: "transferCandidate", input: { snapshotId: "s1", candidateId: candAlias, storageId: landingSpec.id } });
          actions.push(
            sc.useBoundMark
              ? { name: "markObtained", input: { episodes: [{ code: "MOVIE", videoFileIds: [scopedFile] }] } }
              : { name: "markObtained", input: { codes: ["MOVIE"] } },
          );
          if (sc.isReplace) {
            actions.push({
              name: "reportReplacement",
              input: {
                results: [{ episode: "MOVIE", outcome: "replaced", candidateId: candAlias, fileIds: [scopedFile], note: "新4K" }],
              },
            });
          }
          actions.push({ name: "finish", input: {} });
        } else if (sc.isReplace) {
          actions.push({
            name: "reportReplacement",
            input: { results: [{ episode: "MOVIE", outcome: "not_found", note: "无可用替换源" }] },
          });
          actions.push({ name: "finish", input: {} });
        } else {
          actions.push({ name: "reportNoCoverage", input: { reason: "no valid source" } });
        }

        let step = 0;
        const model = new MockLanguageModelV3({
          doGenerate: async () => {
            const act = actions[step];
            step += 1;
            return act ? toolCall(act.name, act.input, step) : stopTurn();
          },
        });

        const primaryDrive = drives[sc.primaryIdx]!;
        const result = await runMovieAcquisitionV2AndPersist({
          title: movieTitle,
          categoryParentId: primaryDrive.parents.movies,
          resourceProvider: provider,
          storage: primaryDrive.storage,
          model,
          repository,
          accountId: ACCOUNT,
          connectedStorageId: primarySpec.id,
          drives,
          agentMemory: false,
          ...(sc.isReplace
            ? {
                priorObtained: true,
                userRequest: {
                  requestedEpisodes: ["MOVIE"],
                  prompt: {
                    messages: [],
                    pending: ["MOVIE"],
                    rejected: [{ episode: "MOVIE", label: "old.mkv", sizeBytes: 1_000_000_000, reason: "换源" }],
                    filmObtained: true,
                  },
                  rejectedStore: { list: async () => [], add: async () => {} },
                },
              }
            : {}),
          workflowRun: { id: "run_mov_multi", startedAt: NOW, finishedAt: null },
          now: fixedNow,
        });

        for (const spec of sc.specs) {
          const state = await repository.getTrackedSeasonState(anchor.id, {
            accountId: ACCOUNT,
            connectedStorageId: spec.id,
          });
          const writtenThisRun = spec.id === primarySpec.id || spec.id === landingSpec?.id;
          const touchedDir = writtenThisRun
            ? result.touchedTargetDrives?.find((d) => d.storageId === spec.id)?.directoryIds[0]
            : undefined;
          if (!state) {
            expect(writtenThisRun).toBe(false);
            continue;
          }
          assertStrictlyOwnDirectory(state.season.storageDirectoryId, spec.id, touchedDir, priorDirByDrive.get(spec.id));
          const expectedObtained =
            spec.id === landingSpec?.id || (sc.isReplace && spec.id === primarySpec.id);
          expect(state.episodes[0]?.obtained).toBe(expectedObtained);
        }
      }),
      runs,
    );
  });

  it("TV init, multi-season series, patrol (including no-op / inspect), and replace keep strict per-drive storageDirectoryId affinity", async () => {
    const tvScenarioArb = fc
      .shuffledSubarray([...DRIVE_CATALOG], { minLength: 2, maxLength: 3 })
      .chain((specs) =>
        fc.record({
          specs: fc.constant(specs),
          mode: fc.constantFrom<"type2" | "series" | "type3_land" | "type3_noop" | "type3_inspect" | "replace">(
            "type2",
            "series",
            "type3_land",
            "type3_noop",
            "type3_inspect",
            "replace",
          ),
          primaryIdx: fc.integer({ min: 0, max: specs.length - 1 }),
          s1LandingChoice: fc.integer({ min: -1, max: specs.length - 1 }),
          s2LandingChoice: fc.integer({ min: -1, max: specs.length - 1 }),
          priorS1: fc.array(fc.constantFrom<"none" | "empty" | "own">("none", "empty", "own"), {
            minLength: specs.length,
            maxLength: specs.length,
          }),
          priorS2: fc.array(fc.constantFrom<"none" | "empty" | "own">("none", "empty", "own"), {
            minLength: specs.length,
            maxLength: specs.length,
          }),
          useBoundMark: fc.boolean(),
        }),
      );

    await fc.assert(
      fc.asyncProperty(tvScenarioArb, async (sc) => {
        const repository = new InMemoryWorkflowRepository();
        const primarySpec = sc.specs[sc.primaryIdx]!;
        const multiSeason = sc.mode === "series" || sc.mode === "replace";
        const seasonNumbers = multiSeason ? [1, 2] : [1];

        const makeSeason = (sn: number, dirId: string): TrackedSeason => ({
          id: `${tvTitle.id}_s${sn}`,
          mediaTitleId: tvTitle.id,
          seasonNumber: sn,
          status: "active",
          qualityPreference: "4K",
          storageDirectoryId: dirId,
          totalEpisodes: 2,
          latestAiredEpisode: 2,
          latestAiredSource: "metadata",
        });

        const priorDir = new Map<string, string>();
        const executors = new Map<string, FakeStorageExecutor>();
        const precreatedDiskDirs = new Map<string, string>();

        for (const spec of sc.specs) {
          const exec = new FakeStorageExecutor({
            transferOutcomes: {
              [`cand_${spec.id}_s1`]: {
                status: "succeeded",
                providerMessage: "ok",
                files: [{ id: `f_${spec.id}_s1e2`, providerFileId: `f_${spec.id}_s1e2`, storageDirectoryId: "", name: "Show.S01E02.mkv", sizeBytes: 1_000_000, episodeCode: "S01E02" }],
              },
              [`cand_${spec.id}_s2`]: {
                status: "succeeded",
                providerMessage: "ok",
                files: [{ id: `f_${spec.id}_s2e2`, providerFileId: `f_${spec.id}_s2e2`, storageDirectoryId: "", name: "Show.S02E02.mkv", sizeBytes: 1_200_000, episodeCode: "S02E02" }],
              },
            },
          });
          if (sc.mode === "type3_inspect") {
            const showDir = await exec.createDirectory({ name: `${tvTitle.title} (${tvTitle.year}) {tmdb-${tvTitle.tmdbId}}`, parentId: `root_${spec.id}_tv` });
            const s1Dir = await exec.createDirectory({ name: "Season 01", parentId: showDir });
            precreatedDiskDirs.set(`${spec.id}:1`, s1Dir);
          }
          executors.set(spec.id, exec);
        }

        const drives = sc.specs.map((spec) => makeDriveContext(spec, executors.get(spec.id)!));

        for (const [idx, spec] of sc.specs.entries()) {
          for (const sn of seasonNumbers) {
            const priorKind = sn === 1 ? sc.priorS1[idx]! : sc.priorS2[idx]!;
            const mustSeedPrimary =
              spec.id === primarySpec.id &&
              (sc.mode === "type3_land" || sc.mode === "type3_noop" || sc.mode === "type3_inspect" || sc.mode === "replace");
            if (priorKind === "none" && !mustSeedPrimary) continue;
            const dir =
              priorKind === "own" || (mustSeedPrimary && priorKind === "none")
                ? precreatedDiskDirs.get(`${spec.id}:${sn}`) ?? `prior_${spec.id}_s${sn}`
                : "";
            priorDir.set(`${spec.id}:${sn}`, dir);
            const eps = createEpisodeStates({
              trackedSeasonId: `${tvTitle.id}_s${sn}`,
              seasonNumber: sn,
              totalEpisodes: 2,
              latestAiredEpisode: 2,
            }).map((ep) =>
              spec.id === primarySpec.id &&
              (sc.mode === "type3_noop" || ep.episodeCode.endsWith("E01"))
                ? { ...ep, obtained: true, verifiedFileIds: [`seed_${spec.id}_${ep.episodeCode}`] }
                : ep,
            );
            await repository.saveWorkflowRunSnapshot({
              accountId: ACCOUNT,
              connectedStorageId: spec.id,
              title: tvTitle,
              season: makeSeason(sn, dir),
              workflowRun: {
                id: `seed_${spec.id}_s${sn}`,
                kind: "type2_init",
                status: sc.mode === "type3_noop" ? "succeeded" : "partial",
                trackedSeasonId: `${tvTitle.id}_s${sn}`,
                startedAt: "2026-11-01T00:00:00.000Z",
                finishedAt: "2026-11-01T00:01:00.000Z",
                auditEvents: [],
              },
              episodes: eps,
              resourceSnapshots: [],
              decisions: [],
              transferAttempts: [],
              notifications: [],
            });
          }
        }

        const s1Spec = sc.s1LandingChoice >= 0 ? sc.specs[sc.s1LandingChoice] : undefined;
        const s2Spec = multiSeason && sc.s2LandingChoice >= 0 ? sc.specs[sc.s2LandingChoice] : undefined;
        const seasonUrl = (spec: DriveSpec, sn: number) => `${spec.shareUrl}${sn}`;

        const candidates = [
          ...(s1Spec
            ? [{ id: `cand_${s1Spec.id}_s1`, snapshotId: "snap_tv", index: 0, title: "示例剧 S01E02 4K 中字", type: s1Spec.candidateType, source: "pansou", providerPayload: { url: seasonUrl(s1Spec, 1) } }]
            : []),
          ...(s2Spec
            ? [{ id: `cand_${s2Spec.id}_s2`, snapshotId: "snap_tv", index: s1Spec ? 1 : 0, title: "示例剧 S02E02 4K 中字", type: s2Spec.candidateType, source: "pansou", providerPayload: { url: seasonUrl(s2Spec, 2) } }]
            : []),
        ];
        const provider: ResourceProvider = {
          search: async ({ keyword }): Promise<ResourceSnapshot> => ({
            id: "snap_tv",
            provider: "pansou",
            keyword,
            createdAt: NOW,
            candidates,
          }),
        };

        const actions: Array<{ name: string; input: unknown }> = [];
        if (sc.mode === "type3_inspect") {
          actions.push({ name: "inspectTargetDir", input: { season: 1 } });
          actions.push({ name: "reportNoCoverage", input: { reason: "inspected only" } });
        } else if (sc.mode === "replace") {
          actions.push({ name: "viewResourceSnapshot", input: {} });
          if (s2Spec) {
            const alias = s1Spec ? "s1-2" : "s1-1";
            const scopedFile = `${s2Spec.id}::f_${s2Spec.id}_s2e2`;
            actions.push({ name: "transferCandidate", input: { snapshotId: "s1", candidateId: alias, storageId: s2Spec.id } });
            actions.push({ name: "moveToSeason", input: { moves: [{ season: 2, fileIds: [scopedFile] }] } });
            actions.push({ name: "markObtained", input: { codes: ["S02E02"] } });
            actions.push({
              name: "reportReplacement",
              input: { results: [{ episode: "S02E01", outcome: "not_found", note: "无替换源" }] },
            });
            actions.push({ name: "discardStaging", input: {} });
            actions.push({ name: "finish", input: {} });
          } else {
            actions.push({
              name: "reportReplacement",
              input: { results: [{ episode: "S02E01", outcome: "not_found", note: "无替换源" }] },
            });
            actions.push({ name: "finish", input: {} });
          }
        } else if (sc.mode !== "type3_noop") {
          actions.push({ name: "viewResourceSnapshot", input: {} });
          const landedCodes: string[] = [];
          const boundItems: Array<{ code: string; videoFileIds: string[] }> = [];
          if (s1Spec) {
            const scoped = `${s1Spec.id}::f_${s1Spec.id}_s1e2`;
            actions.push({ name: "transferCandidate", input: { snapshotId: "s1", candidateId: "s1-1", storageId: s1Spec.id } });
            actions.push({ name: "moveToSeason", input: { moves: [{ season: 1, fileIds: [scoped] }] } });
            landedCodes.push("S01E02");
            boundItems.push({ code: "S01E02", videoFileIds: [scoped] });
          }
          if (s2Spec) {
            const alias = s1Spec ? "s1-2" : "s1-1";
            const scoped = `${s2Spec.id}::f_${s2Spec.id}_s2e2`;
            actions.push({ name: "transferCandidate", input: { snapshotId: "s1", candidateId: alias, storageId: s2Spec.id } });
            actions.push({ name: "moveToSeason", input: { moves: [{ season: 2, fileIds: [scoped] }] } });
            landedCodes.push("S02E02");
            boundItems.push({ code: "S02E02", videoFileIds: [scoped] });
          }
          if (landedCodes.length > 0) {
            actions.push(
              sc.useBoundMark
                ? { name: "markObtained", input: { episodes: boundItems } }
                : { name: "markObtained", input: { codes: landedCodes } },
            );
            actions.push({ name: "discardStaging", input: {} });
            actions.push({ name: "finish", input: {} });
          } else {
            actions.push({ name: "reportNoCoverage", input: { reason: "no source" } });
          }
        }

        let step = 0;
        const model = new MockLanguageModelV3({
          doGenerate: async () => {
            const act = actions[step];
            step += 1;
            return act ? toolCall(act.name, act.input, step) : stopTurn();
          },
        });

        const primaryDrive = drives[sc.primaryIdx]!;
        const common = {
          title: tvTitle,
          categoryParentId: primaryDrive.parents.tv,
          resourceProvider: provider,
          storage: primaryDrive.storage,
          model,
          repository,
          accountId: ACCOUNT,
          connectedStorageId: primarySpec.id,
          drives,
          agentMemory: false,
          workflowRun: { id: "run_tv_pbt", startedAt: NOW, finishedAt: null },
          now: fixedNow,
        };

        let touchedDrives: Awaited<ReturnType<typeof runType2InitializationV2AndPersist>>["touchedTargetDrives"];
        if (sc.mode === "type2") {
          const res = await runType2InitializationV2AndPersist({
            ...common,
            season: makeSeason(1, priorDir.get(`${primarySpec.id}:1`) ?? ""),
          });
          touchedDrives = res.touchedTargetDrives;
        } else if (sc.mode === "series") {
          const res = await runSeriesInitializationV2AndPersist({
            ...common,
            seasons: [
              { seasonNumber: 1, totalEpisodes: 2, latestAiredEpisode: 2 },
              { seasonNumber: 2, totalEpisodes: 2, latestAiredEpisode: 2 },
            ],
            seasonQualityRecord: "4K",
          });
          touchedDrives = res.touchedTargetDrives;
        } else if (sc.mode === "replace") {
          const s1State = (await repository.getTrackedSeasonState(`${tvTitle.id}_s1`, { accountId: ACCOUNT, connectedStorageId: primarySpec.id }))!;
          const s2State = (await repository.getTrackedSeasonState(`${tvTitle.id}_s2`, { accountId: ACCOUNT, connectedStorageId: primarySpec.id }))!;
          const res = await runReplaceRequestV2AndPersist({
            ...common,
            seasons: [
              { season: s1State.season, episodes: s1State.episodes },
              { season: s2State.season, episodes: s2State.episodes },
            ],
            lockSeasonNumber: 2,
            lockAuditEvents: [],
            userRequest: {
              requestedEpisodes: ["S02E01"],
              prompt: {
                messages: [],
                pending: ["S02E01"],
                rejected: [{ episode: "S02E01", label: "old.mkv", sizeBytes: 1_000_000, reason: "换源" }],
              },
              rejectedStore: {
                list: async () => [],
                add: async () => {},
              },
            },
          });
          touchedDrives = res.touchedTargetDrives;
        } else {
          const s1State = (await repository.getTrackedSeasonState(`${tvTitle.id}_s1`, { accountId: ACCOUNT, connectedStorageId: primarySpec.id }))!;
          const res = await runType3MonitoringV2AndPersist({
            ...common,
            season: s1State.season,
            episodes: s1State.episodes,
          });
          touchedDrives = res.touchedTargetDrives;
        }

        for (const sn of seasonNumbers) {
          const seenNonEmptyDirs = new Map<string, string>();
          for (const spec of sc.specs) {
            const state = await repository.getTrackedSeasonState(`${tvTitle.id}_s${sn}`, {
              accountId: ACCOUNT,
              connectedStorageId: spec.id,
            });
            if (!state) continue;
            const landedHere =
              sc.mode !== "type3_noop" &&
              sc.mode !== "type3_inspect" &&
              (sn === 1 ? sc.mode !== "replace" && spec.id === s1Spec?.id : spec.id === s2Spec?.id);
            const writtenThisRun = spec.id === primarySpec.id || landedHere;
            const touchedDir = writtenThisRun
              ? touchedDrives?.find((d) => d.storageId === spec.id)?.seasonDirectoryIds[sn]
              : undefined;
            assertStrictlyOwnDirectory(
              state.season.storageDirectoryId,
              spec.id,
              touchedDir,
              priorDir.get(`${spec.id}:${sn}`),
            );
            if (state.season.storageDirectoryId !== "") {
              expect(seenNonEmptyDirs.has(state.season.storageDirectoryId)).toBe(false);
              seenNonEmptyDirs.set(state.season.storageDirectoryId, spec.id);
            }
          }
        }
      }),
      runs,
    );
  });
});
