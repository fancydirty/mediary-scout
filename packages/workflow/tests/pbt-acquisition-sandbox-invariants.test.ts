import { MockLanguageModelV3 } from "ai/test";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { AgentContentFilterError } from "../src/agent-error.js";
import type { AgentPhase, AgentToolEvent } from "../src/acquisition-v2/activity.js";
import { runAcquisitionAgent } from "../src/acquisition-v2/agent-loop.js";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import { bindRecoveryDirectories, withStagingCleanup } from "../src/acquisition-v2/directory-lifecycle.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { makeProgressSink } from "../src/acquisition-v2/progress-sink.js";
import { RealResourceProviderV2 } from "../src/acquisition-v2/real-provider-adapter.js";
import { RealStorageV2 } from "../src/acquisition-v2/real-storage-adapter.js";
import { resourceLinkKey } from "../src/acquisition-v2/resource-link.js";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { Storage115Simulator } from "../src/acquisition-v2/storage-115-simulator.js";
import type { ResourceCandidate, WorkflowRunProgress } from "../src/domain.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import type { Pan123Client, Pan123Item } from "../src/pan123-client.js";
import { Pan123StorageExecutor } from "../src/pan123-storage-executor.js";

const runs = { numRuns: 150, seed: 0x2501 };
const instant = "2026-09-30T23:59:59.999Z";
const emptyProvider = new FakeResourceProviderV2({ results: {} });

const moveRound = fc.record({
  movedCount: fc.nat(8),
  response: fc.constantFrom("partial", "throw", "ack"),
  listing: fc.constantFrom("current", "staging-lag", "target-lag", "preflight-error"),
});

describe("sandbox and directory lifecycle properties", () => {
  it("preserves the sole copy of every attempted staged video across partial moves, stale listings and cleanup", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 2 }), { minLength: 1, maxLength: 8 }),
      fc.array(moveRound, { minLength: 1, maxLength: 5 }),
      fc.constantFrom("sandbox", "harness-return", "harness-throw"),
      fc.constantFrom("success", "remove-error", "readback-error"),
      async (fileSeasons, rounds, cleanup, cleanupFault) => {
        const storage = new Storage115Simulator({ packs: { pack: { files: fileSeasons.map((_, i) => ({ path: `nested/video-${i}.mkv`, sizeBytes: 10 + i })) } } });
        const staging = await storage.createDirectory({ name: "staging-run", parentId: "root" });
        const targets = {
          1: await storage.createDirectory({ name: "Season 01", parentId: "root" }),
          2: await storage.createDirectory({ name: "Season 02", parentId: "root" }),
        };
        await storage.transferCandidate({ candidateId: "pack", intoDirectoryId: staging });
        const executor = Object.assign(new FakeStorageExecutor(), {
          moveFiles: (input: Parameters<Storage115Simulator["moveFiles"]>[0]) => storage.moveFiles(input),
          listTree: async (input: Parameters<Storage115Simulator["listTree"]>[0]) =>
            (await storage.listTree(input)).map(({ id, path, sizeBytes }) => ({ providerFileId: id, path, sizeBytes })),
          removeDirectory: async (directoryId: string) => ({ removed: (await storage.removeDirectory({ directoryId })).removed.length > 0 }),
        });
        const adapter = new RealStorageV2({ executor, workflowRunId: "run", registry: new CandidateRegistry() });
        const sandbox = new TaskSandbox({ provider: emptyProvider, storage: adapter, stagingDirectoryId: staging, targetSeasonDirectoryIds: targets });
        const files = (await sandbox.inspectStaging()).map((file, i) => ({ ...file, season: fileSeasons[i]! }));
        const realList = storage.listTree.bind(storage);
        const realMove = storage.moveFiles.bind(storage);
        const realRemove = storage.removeDirectory.bind(storage);
        const rejected = new Error("simulated run-body failure");
        const handle = async () => {
          for (const { movedCount, response, listing } of rounds) {
            const staged = new Set((await realList({ directoryId: staging })).map((file) => file.id));
            const moves = [1, 2].map((season) => ({ season, fileIds: files.filter((f) => f.season === season && staged.has(f.id)).map((f) => f.id) }))
              .filter((move) => move.fileIds.length > 0);
            if (moves.length === 0) break;
            storage.listTree = async (input) => {
              if (listing === "preflight-error" && input.directoryId === staging) throw new Error("staging listing failed");
              const visible = await realList(input);
              if (listing === "staging-lag" && input.directoryId === staging) return visible.slice(1);
              if (listing === "target-lag" && input.directoryId !== staging) return [];
              return visible;
            };
            storage.moveFiles = async (input) => {
              const result = await realMove({ ...input, fileIds: input.fileIds.slice(0, movedCount) });
              if (response === "throw") throw new Error("move error after possible partial success");
              // 115/Quark-style acknowledgement reports every requested id, not a read-back.
              return response === "ack" ? { moved: input.fileIds } : result;
            };
            await sandbox.moveToSeason({ moves }).catch((error: unknown) => {
              expect(error).toBeInstanceOf(Error);
              expect((error as Error).message).toMatch(/MOVE_NOT_DONE|SANDBOX_FILES_NOT_IN_STAGING/);
            });
          }
          if (cleanup === "harness-throw") throw rejected;
          return "body result";
        };
        const deletedIds: string[] = [];
        storage.removeDirectory = async ({ directoryId }) => {
          expect(directoryId).toBe(staging);
          if (cleanupFault === "remove-error") throw new Error("remove failed");
          deletedIds.push(...(await realList({ directoryId })).map((file) => file.id));
          return realRemove({ directoryId });
        };
        if (cleanup === "sandbox") {
          await handle();
          await sandbox.discardStaging().catch((error: unknown) => expect(String(error)).toMatch(/STAGING_HOLDS_UNMOVED|remove failed/));
        } else {
          const result = withStagingCleanup({
            stagingDirectoryId: staging, parentDirectoryId: "root",
            executor: {
              removeDirectory: (directoryId) => executor.removeDirectory(directoryId),
              listChildDirectories: async () => {
                if (cleanupFault === "readback-error") throw new Error("stale parent listing failed");
                return (await storage.listSubdirectories({ directoryId: "root" })).map(({ id, path }) => ({ id, name: path }));
              },
            },
            keep: () => {
              const fileCount = sandbox.unmovedStagingFileIds().length;
              return fileCount ? { fileCount } : null;
            },
          }, handle);
          if (cleanup === "harness-throw") await expect(result).rejects.toBe(rejected);
          else await expect(result).resolves.toBe("body result");
        }
        expect(deletedIds).toEqual([]);
      },
    ), runs);
  });

  it("reaches the provider through unhealthy/throwing prefixes, strips modifiers, and caches only the healthy result", async () => {
    const prefix = fc.array(fc.constantFrom("unreachable", "degraded", "protocol_error", "throw"), { minLength: 1, maxLength: 9 });
    const modifiers = fc.array(fc.constantFrom("4K", "1080p", "中字", "2160P", "BluRay", "WEB-DL", "双语"), { minLength: 1, maxLength: 5 });
    await fc.assert(fc.asyncProperty(fc.nat(500), prefix, modifiers, async (n, failures, suffixes) => {
      const title = `Feature ${n}`;
      const calls: string[] = [];
      const sandbox = new TaskSandbox({ searchBudget: 1, provider: {
        async search(keyword) {
          const state = failures[calls.length] ?? "healthy";
          calls.push(keyword);
          if (state === "throw") throw new Error("temporary provider fault");
          return {
            id: `s${calls.length}`, keyword,
            candidates: state === "healthy" ? [{ id: "found", title: "Recovered candidate" }] : [],
            sourceHealth: { status: state, unhealthySources: state === "healthy" ? [] : ["test-source"] },
          };
        },
      } });
      expect((await sandbox.searchResources(suffixes.join(" "))).refused).toBeDefined();
      for (const [i, failure] of failures.entries()) {
        const search = sandbox.searchResources(`  ${title}  ${suffixes.join("  ")}  `);
        if (failure === "throw") await expect(search).rejects.toThrow("temporary provider fault");
        else await expect(search).resolves.toMatchObject({ snapshot: { id: `s${i + 1}` } });
      }
      const healthy = await sandbox.searchResources(`${title} ${suffixes[0]}`);
      expect(healthy.snapshot?.candidates.map(({ id }) => id)).toEqual(["found"]);
      const repeat = await sandbox.searchResources(`${title.toUpperCase()} ${[...suffixes].reverse().join(" ")}`);
      expect(repeat.deduped).toBe(true);
      expect(repeat.snapshot).toEqual(healthy.snapshot);
      expect(calls).toEqual(Array<string>(failures.length + 1).fill(title));
    }), runs);
  });

  it("does not charge distinct-keyword budget for throws on other keywords", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 7 }), fc.array(fc.nat(20), { minLength: 1, maxLength: 12 }), async (budget, failingKeywords) => {
      const calls: string[] = [];
      const sandbox = new TaskSandbox({ searchBudget: budget, provider: {
        async search(keyword) {
          calls.push(keyword);
          if (keyword.startsWith("broken")) throw new Error("provider refused");
          return { id: keyword, keyword, candidates: [] };
        },
      } });
      const broken = failingKeywords.map((n) => `broken-${n}`);
      const healthy = Array.from({ length: budget }, (_, i) => `healthy-${i}`);
      for (const keyword of broken) await expect(sandbox.searchResources(keyword)).rejects.toThrow("provider refused");
      for (const keyword of healthy) expect((await sandbox.searchResources(keyword)).snapshot?.keyword).toBe(keyword);
      expect((await sandbox.searchResources("one-too-many")).refused).toBeDefined();
      expect(calls).toEqual([...broken, ...healthy]);
    }), runs);
  });

  it("allows writes only to a staging child reached through the target work and an allowed root", async () => {
    await fc.assert(fc.asyncProperty(
      fc.nat(300), fc.boolean(), fc.boolean(),
      fc.constantFrom("target", "sibling", "unrelated", "rounded-alias", "season-dir"),
      fc.array(fc.nat(50), { maxLength: 5 }),
      async (salt, allowed, swapRoots, requested, noise) => {
        const id = (offset: number) => String(2n ** 57n + 64n * BigInt(salt) + BigInt(offset));
        const [root1, root2, outside, show, sibling, unrelated, staging, siblingStaging, unrelatedStaging, seasonDir, roundedAlias] =
          [id(64), id(96), id(128), id(160), id(192), id(224), id(256), id(288), id(320), id(352), id(257)];
        // The exact target id and the unrelated requested alias collide as JS numbers.
        expect(Number(staging)).toBe(Number(roundedAlias));
        const folder = (id: string, name: string): Pan123Item => ({ id, name, size: 0, etag: "", isFolder: true });
        const tree = new Map<string, Pan123Item[]>([
          [root1, [folder(sibling, "Sibling"), ...noise.map((n, i) => folder(id(512 + i), `Noise ${n}`))]],
          [root2, allowed ? [folder(show, "Target")] : []],
          [outside, [folder(unrelated, "Unrelated"), ...(allowed ? [] : [folder(show, "Target")])]],
          [show, [folder(seasonDir, "Season 01"), folder(staging, "staging-target")]],
          [sibling, [folder(siblingStaging, "staging-sibling")]],
          [unrelated, [folder(unrelatedStaging, "staging-unrelated"), folder(roundedAlias, "staging-alias")]],
        ]);
        const trash = vi.fn<Pan123Client["trash"]>(async () => {});
        const roots = swapRoots ? [root2, root1] : [root1, root2];
        const client: Pick<Pan123Client, "listFiles" | "createFolder" | "trash"> = {
          listFiles: async (directoryId) => tree.get(directoryId) ?? [],
          createFolder: async () => { throw new Error("binding should not create a Season 01 that already exists"); },
          trash,
        };
        const executor = new Pan123StorageExecutor({ client: client as Pan123Client, writeScopeDirectoryIds: roots, sleep: async () => {} });
        const requestedId = { target: staging, sibling: siblingStaging, unrelated: unrelatedStaging, "rounded-alias": roundedAlias, "season-dir": seasonDir }[requested];
        const bind = bindRecoveryDirectories({ executor, showDirectoryId: show, stagingDirectoryId: requestedId, categoryDirectoryIds: roots, seasons: [1] });
        if (allowed && requested === "target") {
          await expect(bind).resolves.toEqual({ showDirectoryId: show, stagingDirectoryId: staging, seasonDirectoryIds: { 1: seasonDir } });
          await expect(executor.removeDirectory(staging)).resolves.toEqual({ removed: true });
          expect(trash).toHaveBeenCalledExactlyOnceWith([{ id: staging, isFolder: true }]);
        } else {
          await expect(bind).rejects.toThrow(/STAGING_RECOVERY_UNREACHABLE/);
          expect(trash).not.toHaveBeenCalled();
        }
        for (const unbound of [siblingStaging, unrelatedStaging, roundedAlias]) {
          await expect(executor.removeDirectory(unbound)).rejects.toThrow(/WRITE_SCOPE_VIOLATION/);
        }
      },
    ), runs);
  });
});

const channels = {
  quark: (key: number, equivalent: boolean) => `https://pan.quark.cn/s/share${key}${equivalent ? "?pwd=other" : ""}`,
  uc: (key: number, equivalent: boolean) => `https://drive.uc.cn/s/share${key}${equivalent ? "#提取码:5656" : ""}`,
  "115": (key: number, equivalent: boolean) => `https://115.com/s/share${key}${equivalent ? "?password=abcd" : ""}`,
  magnet: (key: number, equivalent: boolean) => {
    const hash = (0xa000 + key).toString(16).padStart(40, "0");
    return `magnet:?xt=urn:btih:${equivalent ? `${hash.toUpperCase()}&dn=Alternate` : hash}`;
  },
};
const channel = fc.constantFrom<keyof typeof channels>("quark", "uc", "115", "magnet");

it("hard-rejects only exact resource identities while retaining fuzzy title/size neighbors as selectable", async () => {
  const exactSize = 1000;
  await fc.assert(fc.asyncProperty(
    channel, fc.nat(1000),
    fc.shuffledSubarray(["exact", "fuzzy", "different-size", "different-title", "other-brand"], { minLength: 1 }),
    fc.array(fc.record({ type: channel, size: fc.integer({ min: 960, max: 1040 }), sameTitle: fc.boolean() }), { maxLength: 10 }),
    fc.integer({ min: -19, max: 19 }),
    async (brand, key, kinds, noise, delta) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const rejectedUrl = channels[brand](key, false);
        const linkKey = resourceLinkKey(rejectedUrl);
        expect(linkKey).not.toBeNull();
        const candidates: ResourceCandidate[] = [];
        const expected = new Map<string, boolean>();
        const add = (type: keyof typeof channels, identity: number, size: number, sameTitle: boolean, exact = false) => {
          const index = candidates.length + 1;
          const id = `candidate-${index}`;
          const title = `${sameTitle ? "Feature Film" : "Different Film"} [1080p] [${size}MB].mkv`;
          candidates.push({ id, snapshotId: "pool", index, title, type, source: "fake", providerPayload: { url: channels[type](identity, true), sizeBytes: size * 1024 ** 2 } });
          if (!exact) expected.set(id, sameTitle && Math.abs(size - exactSize) <= 20);
        };
        for (const kind of kinds) {
          switch (kind) {
            case "exact": add(brand, key, 1040, false, true); break;
            case "fuzzy": add(brand, key + 1, exactSize + delta, true); break;
            case "different-size": add(brand, key + 2, 1021, true); break;
            case "different-title": add(brand, key + 3, exactSize, false); break;
            case "other-brand": add(brand === "quark" ? "uc" : "quark", key, exactSize, true); break;
          }
        }
        noise.forEach(({ type, size, sameTitle }, i) => add(type, key + i + 4, size, sameTitle));
        const registry = new CandidateRegistry();
        const adapter = new RealResourceProviderV2({
          workflowRunId: "replacement", registry,
          provider: { search: async ({ keyword }) => ({ id: "pool", provider: "fake", keyword, candidates, createdAt: instant }) },
          rejectedResources: { list: async () => [{ linkKey, label: "Feature Film [BluRay].mkv", sizeBytes: exactSize * 1024 ** 2 }] },
        });
        const result = await adapter.search("Feature Film");
        expect(result.candidates.map((row) => registry.get(row.id)?.id)).toEqual([...expected.keys()]);
        expect(adapter.snapshots()[0]?.candidates.map(({ id }) => id)).toEqual([...expected.keys()]);
        for (const { id } of candidates) expect(registry.get(id) !== undefined).toBe(expected.has(id));
        for (const row of result.candidates) {
          const selected = registry.get(row.id)!;
          if (expected.get(selected.id)) expect(row.title).toContain("疑似与已拒绝的旧源同版本");
          else expect(row.title).toBe(selected.title);
        }
      } finally {
        log.mockRestore();
      }
    },
  ), runs);
});

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};
const tool = (toolName: string, input: object = {}) => ({ toolName, input });
const toolStep = (calls: ReturnType<typeof tool>[]) => ({
  content: calls.map(({ toolName, input }, i) => ({ type: "tool-call" as const, toolCallId: `call-${i}`, toolName, input: JSON.stringify(input) })),
  usage, warnings: [], finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
});
const textStep = (reason: "stop" | "content-filter") => ({ content: [], usage, warnings: [], finishReason: { unified: reason, raw: reason } });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const phase = fc.constantFrom<AgentPhase>("search", "pick", "transfer", "verify", "organize", "mark", "finalize");

describe("agent termination and progress properties", { timeout: 20_000 }, () => {
  it("classifies content-filter without transfer evidence as a model interruption and never launches recovery", async () => {
    // Stay below the repetition stop so the scripted filter response is always reached.
    const prelude = fc.array(fc.boolean(), { maxLength: 3 });
    await fc.assert(fc.asyncProperty(prelude, fc.boolean(), async (steps, movie) => {
      const storage = new Storage115Simulator();
      const staging = await storage.createDirectory({ parentId: "root", name: "staging" });
      const sandbox = new TaskSandbox({ provider: emptyProvider, storage, stagingDirectoryId: staging });
      const called: string[] = [];
      let turns = 0;
      const model = new MockLanguageModelV3({ doGenerate: async () => {
        const step = turns++;
        if (step < steps.length) return steps[step]
          ? toolStep([tool("inspectStaging")])
          : toolStep([tool("searchResources", { keyword: `Example ${step}` })]);
        if (step === steps.length) return textStep("content-filter");
        if (step === steps.length + 1) return toolStep([tool("reportNoCoverage", { reason: "bogus recovery result" })]);
        return textStep("stop");
      } });
      await expect(runAcquisitionAgent({ sandbox, model, movie, system: "system", prompt: "prompt", maxSteps: steps.length + 4,
        onProgress: (event) => called.push(event.toolName),
      })).rejects.toBeInstanceOf(AgentContentFilterError);
      expect(turns).toBe(steps.length + 1);
      expect(called).not.toContain("__recovery");
      expect(sandbox.auditTrail().map(({ type }) => type)).not.toContain("no_coverage_reported");
    }), runs);
  });

  it("runs earlier calls but not the suffix of the same step after the first successful terminal tool", async () => {
    const harmless = fc.constantFrom("inspectStaging", "inspectTargetDir");
    const suffix = fc.array(fc.constantFrom("inspectStaging", "finish", "reportNoCoverage", "searchResources"), { minLength: 1, maxLength: 5 });
    await fc.assert(fc.asyncProperty(fc.array(harmless, { maxLength: 4 }), fc.boolean(), fc.boolean(), suffix, async (prefix, finish, failedFirst, tail) => {
      const sandbox = new TaskSandbox({ provider: emptyProvider, need: ["S01E01"] });
      // Leave a visibly asynchronous prefix before the terminal; the tool SDK runs same-step calls concurrently.
      vi.spyOn(sandbox, "inspectStaging").mockImplementation(async () => { await tick(); return []; });
      vi.spyOn(sandbox, "inspectTargetDir").mockImplementation(async () => { await tick(); return []; });
      if (finish) await sandbox.markObtained({ codes: ["S01E01"] });
      const failed = tool("reportNoCoverage", { reason: "not yet searched" });
      const terminal = finish ? tool("finish") : tool("reportNoCoverage", { reason: "after evidence" });
      const pre = [
        ...prefix.map((name) => tool(name)),
        ...(failedFirst ? [failed, ...(finish ? [] : [tool("finish")])] : []),
        tool("searchResources", { keyword: "example" }),
        terminal,
      ];
      const calls = [...pre, ...tail.map((name) => {
        if (name === "reportNoCoverage") return tool(name, { reason: "must not run" });
        if (name === "searchResources") return tool(name, { keyword: "must not search" });
        return tool(name);
      })];
      const started: string[] = [];
      const events: AgentToolEvent[] = [];
      let turns = 0;
      const model = new MockLanguageModelV3({ doGenerate: async () => turns++ === 0 ? toolStep(calls) : textStep("stop") });
      const result = await runAcquisitionAgent({ sandbox, model, system: "system", prompt: "prompt", maxSteps: 3,
        onProgress: (event) => { events.push(event); if (event.stage === "start" && !event.toolName.startsWith("__")) started.push(event.toolName); },
      });
      expect(started).toEqual(pre.map(({ toolName }) => toolName));
      if (failedFirst) expect(events.find((event) => event.toolName === failed.toolName && event.stage === "end")?.ok).toBe(false);
      const terminalStart = events.map((event) => event.toolName === terminal.toolName && event.stage === "start").lastIndexOf(true);
      expect(events.slice(0, terminalStart).filter((event) => event.stage === "end")).toHaveLength(pre.length - 1);
      expect(result.steps).toBe(1);
      expect(turns).toBe(1);
    }), runs);
  });

  it("persists monotonically and keeps the last non-silent state under arbitrary write delays", async () => {
    const batch = fc.array(fc.record({ phase, silence: fc.boolean(), lag: fc.integer({ min: 1, max: 20 }), lull: fc.nat(8) }), { minLength: 1, maxLength: 12 });
    await fc.assert(fc.asyncProperty(batch, fc.integer({ min: 1, max: 20 }), async (events, initialLag) => {
      let elapsed = 0;
      let lag = initialLag;
      let final = { activity: "Initial transfer", phase: "transfer" as AgentPhase };
      const pending: Array<{ at: number; complete: () => void }> = [];
      const persisted: WorkflowRunProgress[] = [];
      const advanceTo = async (target: number) => {
        while (true) {
          const next = pending.sort((a, b) => a.at - b.at)[0];
          if (!next || next.at > target) break;
          pending.shift();
          elapsed = next.at;
          next.complete();
          await tick(); // drain the serializer's promise continuations
        }
        elapsed = target;
      };
      const sink = makeProgressSink({ workflowRunId: "run", now: () => new Date(Date.parse(instant) + elapsed).toISOString(), repository: {
        updateWorkflowRunProgress: async (run, progress) => {
          expect(run).toBe("run");
          await new Promise<void>((resolve) => { pending.push({ at: elapsed + lag, complete: resolve }); });
          persisted.push(progress);
        },
      } });
      sink({ toolName: "transferCandidate", args: {}, ...final });
      for (const [i, e] of events.entries()) {
        await advanceTo(elapsed + e.lull);
        lag = e.lag;
        const state = { activity: `tool ${i} finished`, phase: e.phase };
        if (e.silence) {
          sink({ toolName: "readSkill", args: {}, ...state, silent: true });
        } else {
          sink({ toolName: i === 0 ? "transferCandidate" : "inspectStaging", args: {}, ...state });
          // Ends may overlap the initial transfer's in-flight entry; drain it before checking final state.
          sink({ toolName: "transferCandidate", args: {}, ...state, stage: "end" });
          sink({ toolName: "inspectStaging", args: {}, ...state, stage: "end" });
          final = state;
        }
      }
      sink({ toolName: "readSkill", args: {}, phase: "search", activity: "silent suffix", silent: true });
      await advanceTo(elapsed + 1000);
      expect(pending).toEqual([]);
      const percentages = persisted.map(({ percent }) => percent);
      expect(percentages).toEqual([...percentages].sort((a, b) => a - b));
      expect(persisted.at(-1)).toMatchObject(final);
    }), runs);
  });

  it("enforces OCR edge-case invariants: non-derived recovery Season guard, materialized hold, delayed arrival clearance, and conflicting move rejection", async () => {
    // 1. 115/Quark recovery (no categoryDirectoryIds) still refuses Season 01 as staging.
    await expect(
      bindRecoveryDirectories({
        executor: {
          createDirectory: async () => "created",
          listChildDirectories: async () => [{ id: "dir_season_1", name: "Season 01" }],
        },
        showDirectoryId: "dir_show",
        stagingDirectoryId: "dir_season_1",
        seasons: [1],
      }),
    ).rejects.toThrow(/STAGING_RECOVERY_UNREACHABLE/);

    // 2. Materialized transfer ID omitted from both lagging staging listings still pins staging on refused move.
    const sim = new Storage115Simulator({
      packs: { cand_1: { files: [{ path: "Show.S01E01.mkv", sizeBytes: 500_000_000 }] } },
    });
    const stg = await sim.createDirectory({ name: "staging-run", parentId: "root" });
    const s1 = await sim.createDirectory({ name: "Season 01", parentId: "root" });
    const s2 = await sim.createDirectory({ name: "Season 02", parentId: "root" });
    let stagingVisible = false;
    let seasonVisible = false;
    const moveCalls: Array<{ fileIds: string[]; targetDirectoryId: string }> = [];
    const realList = sim.listTree.bind(sim);
    const realMove = sim.moveFiles.bind(sim);
    const laggingStorage = Object.assign(sim, {
      moveResultNeedsReadback: true as const,
      listTree: async (input: { directoryId: string; maxDepth?: number }) => {
        if (input.directoryId === stg && !stagingVisible) return [];
        if (input.directoryId === s1 && !seasonVisible) return [];
        return realList(input);
      },
      moveFiles: async (req: { fileIds: string[]; targetDirectoryId: string }) => {
        moveCalls.push(req);
        return realMove(req);
      },
    });
    const provider = new FakeResourceProviderV2({
      results: { Show: [{ id: "cand_1", title: "Show S01E01 1080p", drive: "115" }] },
    });
    const box = new TaskSandbox({
      provider,
      storage: laggingStorage,
      stagingDirectoryId: stg,
      targetSeasonDirectoryIds: { 1: s1, 2: s2 },
      need: ["S01E01"],
    });
    const searchRes = await box.searchResources("Show");
    const snapId = searchRes.snapshot!.id;
    const alias = searchRes.snapshot!.candidates[0]!.id;
    const transferRes = await box.transferCandidate({ snapshotId: snapId, candidateId: alias });
    const matId = transferRes.attempt.materializedFileIds[0]!;
    await expect(box.moveToSeason({ moves: [{ season: 1, fileIds: [matId] }] })).rejects.toThrow(/SANDBOX_FILES_NOT_IN_STAGING/);
    expect(box.unmovedStagingFileIds()).toContain(matId);

    // 3. Conflicting target assignments in one batch abort before touching storage.
    stagingVisible = true;
    await expect(
      box.moveToSeason({
        moves: [
          { season: 1, fileIds: [matId] },
          { season: 2, fileIds: [matId] },
        ],
      }),
    ).rejects.toThrow(/SANDBOX_CONFLICTING_MOVE_TARGETS/);
    expect(moveCalls).toHaveLength(0);

    // 4. First season read-back lags (empty), holding staging; later inspectTargetDir confirms arrival and clears hold.
    await expect(box.moveToSeason({ moves: [{ season: 1, fileIds: [matId] }] })).rejects.toThrow(/MOVE_NOT_DONE/);
    expect(box.unmovedStagingFileIds()).toContain(matId);
    const inspected = (seasonVisible = true, await box.inspectTargetDir({ season: 1 }));
    expect(inspected.map((f) => f.id)).toEqual([matId]);
    expect(box.unmovedStagingFileIds()).toEqual([]);
  });
});
