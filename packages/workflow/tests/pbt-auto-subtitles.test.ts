import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { runAcquisitionV2 } from "../src/acquisition-v2/orchestrator.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import { createLocalSubtitleLandingPort, resolveLocalSubtitleFilePath, saveLocalSubtitleFile } from "../src/local-subtitles.js";
import { runMovieAcquisitionV2AndPersist } from "../src/runner-v2.js";
import { createSqliteWorkflowRepository } from "../src/sqlite.js";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import type { AssrtProviderPort } from "../src/subtitle-provider.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const text = (line: string) => `1\n00:00:01,000 --> 00:00:03,700\n${line}\n`;
const episode = (n: number) => `S01E${String(n).padStart(2, "0")}`;
async function volume(mediaType: "tv" | "movie", seasons = [1]) {
  const repository = new InMemoryWorkflowRepository();
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "mediary-auto-subs-"));
  dirs.push(rootDir);
  const scope = { repository, rootDir, accountId: "acct_a", tmdbId: 17, mediaType };
  const fetched: string[] = [];
  const port = createLocalSubtitleLandingPort({
    ...scope,
    ...(mediaType === "tv" ? { allowedSeasons: seasons } : {}),
    fetchBinary: async (url) => {
      fetched.push(url);
      return Buffer.from(text("这次是新版字幕"));
    },
  });
  return {
    port, fetched, scope,
    rows: () => repository.listLocalSubtitles(scope),
    save: async (episodeCode: string, fileName = "Old.BluRay.chs.srt", body = text("这是上一版字幕")) =>
      (await saveLocalSubtitleFile({
        ...scope, episodeCode, fileName, source: "assrt", sourceRef: "assrt:6",
        seasonNumber: mediaType === "tv" ? 1 : 0, rawBytes: Buffer.from(body),
      })).subtitle,
  };
}

describe("automatic subtitle backup", () => {
  it("only downloads uncovered, landed episodes from a mixed package, even on repeated calls", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom("existing", "new", "absent"), { minLength: 1, maxLength: 7 }),
      async (states) => {
        const { port, fetched, save, rows } = await volume("tv");
        const codes = states.map((_, i) => episode(i + 1));
        const present = codes.filter((_, i) => states[i] !== "absent");
        const wanted = codes.filter((_, i) => states[i] === "new");
        const existing = codes.filter((_, i) => states[i] === "existing");
        for (const code of existing) await save(code);
        const provider: AssrtProviderPort = {
          search: async () => [{ id: 3, title: "Series S01 WEB-DL", lang: "简" }],
          detail: async () => codes.map(code => ({ filename: `Series.${code}.chs.srt`, url: code })),
        };
        const sandbox = new TaskSandbox({ provider: new FakeResourceProviderV2({ results: {} }), need: codes, localSubtitlePort: port });
        await sandbox.primeSubtitleSnapshot("Series", provider);
        if (present.length) await sandbox.markObtained({ codes: present });
        await Promise.all([1, 2].map(() => sandbox.transferSubtitle({ candidateId: 3 })));
        expect(fetched.sort()).toEqual(wanted);
        expect((await rows()).map(row => row.episodeCode).sort()).toEqual(present);
      },
    ), { numRuns: 20, seed: 14 });
  });

  it("uses the agent's chosen season, limits a partial fallback to its remaining gaps, and never retries failed candidates", async () => {
    const { port, fetched, rows } = await volume("tv", [1, 2]);
    const need = ["S01E01", "S02E01", "S02E02"];
    const sandbox = new TaskSandbox({ provider: new FakeResourceProviderV2({ results: {} }), need, localSubtitlePort: port });
    const detail = vi.fn(async (id: number) => {
      if (id === 1) throw new Error("expired");
      if (id === 2) return [{ filename: "[01].chs.srt", url: "primary-01" }];
      return [1, 2, 3].map(n => ({ filename: `[0${n}].chs.srt`, url: `fallback-0${n}` }));
    });
    await sandbox.primeSubtitleSnapshot("Show", {
      search: async () => [1, 2, 3].map(id => ({ id, title: "Show", lang: "简" })), detail,
    });
    await sandbox.markObtained({ codes: need });
    const result = await sandbox.transferSubtitle({ candidateId: 2, fallbackCandidateId: 3, episodes: ["S02E01", "S02E02"] });
    expect(result).toMatchObject({ status: "succeeded", episodes: ["S02E01", "S02E02"], landedCount: 2 });
    await Promise.all([1, 2].map(() => sandbox.transferSubtitle({ candidateId: 1 })));
    expect(detail.mock.calls.map(args => args[0])).toEqual([2, 3, 1]);
    expect(fetched).toEqual(["primary-01", "fallback-02"]);
    expect((await rows()).map(row => row.episodeCode)).toEqual(["S02E01", "S02E02"]);
    expect(sandbox.viewSubtitleSnapshot().neededEpisodes).toEqual(["S01E01"]);
  });

  it.each([["English", "eng", "Hello"], ["日本語", "jpn", "展開です"], ["한국어", "kor", "안녕하세요"]] as const)(
    "checks the configured %s language rather than assuming Chinese", async (language, tag, line) => {
      const { port, save } = await volume("movie");
      await save("MOVIE");
      expect(await port.inspectAvailable!(["MOVIE"], language)).toHaveLength(0);
      await save("MOVIE", `Movie.${tag}.srt`, text(line));
      expect(await port.inspectAvailable!(["MOVIE"], language)).toMatchObject([{ fileName: `Movie.${tag}.srt` }]);
    },
  );

  it.each(["missing", "corrupt", "forced", "foreign", "invalid"] as const)("does not trust %s local evidence", async (state) => {
    const { port, scope, save } = await volume("movie");
    const row = await save("MOVIE", state === "forced" ? "Show.forced.chs.srt" : state === "foreign" ? "Show.jpn.srt" : "Show.chs.srt",
      state === "invalid" ? text("English only") : text("电影"));
    const file = resolveLocalSubtitleFilePath(scope.rootDir, row.storageKey);
    if (state === "missing") await unlink(file);
    if (state === "corrupt") await writeFile(file, text("另一份字幕"));
    const provider = { search: vi.fn(async () => [{ id: 5, title: "Show", lang: "简" }]), detail: async () => [] };
    const sandbox = new TaskSandbox({ provider: new FakeResourceProviderV2({ results: {} }), need: ["MOVIE"], localSubtitlePort: port });
    await sandbox.primeSubtitleSnapshot("Show", provider);
    await sandbox.markObtained({ codes: ["MOVIE"] });
    expect(sandbox.viewSubtitleSnapshot()).toMatchObject({ neededEpisodes: ["MOVIE"] });
    expect(provider.search).toHaveBeenCalledTimes(1);
  });
});

const usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

// Replay only the model and network boundaries. The SDK, sandbox, storage adapter,
// file bindings, local volume, and terminal barrier all run for real.
async function replay(scenario: "embedded" | "existing" | "replace" | "reuse" | "offline" | "empty" | "unconfigured" | "declined") {
  const tv = scenario === "replace" || scenario === "reuse";
  const code = tv ? episode(2) : "MOVIE";
  const { port, fetched, rows, save } = await volume(tv ? "tv" : "movie");
  if (scenario === "existing" || tv) await save(code);
  const file = (id: string, name: string) => ({
    id, name, storageDirectoryId: tv ? "season" : "movie", episodeCode: code, sizeBytes: 5000000, providerFileId: id,
  });
  const executor = new FakeStorageExecutor({
    directories: { staging: [], movie: [], season: tv ? [file("old", "Show.S01E02.BluRay.mkv")] : [] },
    transferOutcomes: {
      video: { status: "succeeded", providerMessage: "ok", files: [file("new", `Show.${code}.WEB-DL.内嵌中字.mkv`)] },
    },
  });
  const search = vi.fn(async () => {
    if (scenario === "offline") throw new Error("provider unavailable");
    if (scenario === "empty") return [];
    return [
      { id: 6, title: "Show BluRay", lang: "简", voteScore: 99 },
      { id: 7, title: "Show WEB-DL", lang: "简" },
      { id: 8, title: "Show WEB-DL", lang: "双语" },
    ];
  });
  const detail = vi.fn(async (id: number) => id === 7
    ? [{ filename: `Show.${code}.eng.srt`, url: "", inlineText: text("English only") }]
    : [{ filename: `Show.${code}.chs.srt`, url: "backup" }]);
  type Batch = Array<[string, unknown]>;
  const batches: Batch[] = [];
  if (tv) {
    batches.push([["inspectTargetDir", { season: 1 }]], [["rejectCurrentSource", {
      rejections: [{ episode: code, fileIds: ["old"] }], reason: "切换到 WEB 版",
    }]]);
  }
  batches.push(
    [["viewResourceSnapshot", {}]],
    [["transferCandidate", { snapshotId: "s1", candidateId: "s1-1" }]],
    tv ? [["moveToSeason", { moves: [{ season: 1, fileIds: ["new"] }] }]] : [["flattenMovie", {}]],
    [["markObtained", { episodes: [{ code, videoFileIds: ["new"] }] }]],
  );
  const shouldFetch = scenario === "replace" || scenario === "embedded";
  const finish: Batch = [];
  if (shouldFetch || tv) finish.push(["transferSubtitle", { candidateId: scenario === "reuse" ? 6 : 7, fallbackCandidateId: 8, episodes: [code] }]);
  if (tv) finish.push(["reportReplacement", { results: [{ episode: code, outcome: "replaced", candidateId: "s1-1", fileIds: ["new"], note: "WEB 版" }] }]);
  finish.push(["finish", {}]);
  batches.push(finish);

  let i = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt, tools }) => {
      const batch = batches[i++]!;
      if (batch === finish) {
        const messages = JSON.stringify(prompt.filter(m => m.role === "tool"));
        const system = JSON.stringify(prompt.find(m => m.role === "system"));
        const active = shouldFetch || tv || scenario === "declined";
        expect(tools?.some(t => t.name === "transferSubtitle")).toBe(active);
        if (active) {
          expect(system).toContain("even with embedded");
          expect(messages).toContain(`"neededEpisodes":["${code}"]`);
          expect(messages).toContain("[8] Show WEB-DL");
          expect(messages).toContain("内嵌中字.mkv");
          if (tv) {
            expect(messages).toContain("Old.BluRay.chs.srt");
            expect(messages).toContain('"endSeconds":3.7');
          }
          if (scenario === "declined") expect(system).toContain("不要另外下载字幕");
        }
      }
      return {
        content: batch.map(([toolName, input], j) => ({ type: "tool-call" as const, toolCallId: `c${i}-${j}`, toolName, input: JSON.stringify(input) })),
        finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
      };
    },
  });
  const target = { title: "Show", aliases: [], year: 2024, tmdbId: 17, qualityPreference: "1080p" };
  const result = await runAcquisitionV2({
    provider: { search: async ({ keyword }) => ({
      id: "one", keyword, provider: "pansou", createdAt: "2026-12-10T00:00:00.000Z",
      candidates: [{ id: "video", snapshotId: "one", index: 0, title: "Show WEB-DL 内嵌中字", source: "pansou", type: "magnet",
        providerPayload: { url: `magnet:?xt=urn:btih:${"c".repeat(40)}` } }],
    }) },
    executor, model, workflowRunId: "backup", stagingDirectoryId: tv ? "staging" : "movie",
    target: tv ? { ...target, kind: "tv", seasons: [1], missingEpisodes: [] } : { ...target, kind: "movie" },
    ...(tv ? {
      targetSeasonDirectoryIds: { 1: "season" },
      userRequest: {
        requestedEpisodes: [code],
        prompt: { messages: [{ body: "换 WEB 版", episodeTags: [code], createdAt: "2026-12-10T00:00:00.000Z" }], pending: [], rejected: [] },
        rejectedStore: { list: async () => [], add: async () => {} },
      },
    } : { targetMovieDirectoryId: "movie" }),
    ...(scenario === "unconfigured" ? {} : { assrtToken: "fake" }),
    ...(scenario === "declined" ? { selectionPreference: "不要另外下载字幕" } : {}),
    originCountries: ["US"], localSubtitlePort: port, assrtProvider: { search, detail },
  });
  expect(i).toBe(batches.length);
  expect(result.coverage.coverageMet).toBe(true);
  expect(result.coverage.bindings[0]?.files[0]?.fileId).toBe("new");
  expect(result.outcome.transferAttempts).toHaveLength(1);
  if (tv) expect(result.replacement?.results[0]?.outcome).toBe("replaced");
  expect(search).toHaveBeenCalledTimes(["existing", "unconfigured"].includes(scenario) ? 0 : 1);
  expect(detail.mock.calls.map(args => args[0])).toEqual(shouldFetch ? [7, 8] : []);
  expect(fetched).toEqual(shouldFetch ? ["backup"] : []);
  const saved = await rows();
  if (shouldFetch) expect(saved.some(r => r.sourceRef === "assrt:8" && r.episodeCode === code)).toBe(true);
  if (tv || scenario === "existing") expect(saved.some(r => r.sourceRef === "assrt:6")).toBe(true);
}

it.each(["embedded", "existing", "replace", "reuse", "offline", "empty", "unconfigured", "declined"] as const)(
  "keeps video and uses only approved subtitle choices in the existing agent turn (%s)", replay,
);

it("persists the configured connector backup and reuses it after reopening the SQLite volume", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediary-connector-reopen-"));
  dirs.push(dir);
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", dir);
  const fetchImpl = vi.fn<typeof fetch>(async url => String(url).endsWith("/search")
    ? Response.json({ status: "ok", results: [{ ref: "opaque", title: "Show WEB-DL", lang: "简" }] })
    : Response.json({ filename: "Show.srt", text: text("这是字幕") }));
  const storage = new FakeStorageExecutor({ transferOutcomes: {
    video: { status: "succeeded", providerMessage: "ok", files: [{
      id: "new", storageDirectoryId: "movies", name: "Show.WEB-DL.内嵌中字.mkv", episodeCode: "MOVIE",
      sizeBytes: 1000000000, providerFileId: "new",
    }] },
  } });
  const now = "2026-12-12T06:00:00.000Z";
  try {
    for (const run of ["first", "again"]) {
      const repository = createSqliteWorkflowRepository({ path: path.join(dir, "db.sqlite") });
      try {
        let i = 0;
        const model = new MockLanguageModelV3({
          doGenerate: async ({ prompt, tools }) => {
            const call = (toolName: string, input: unknown) => ({
              type: "tool-call" as const, toolCallId: `${toolName}-${i}`, toolName, input: JSON.stringify(input),
            });
            expect(tools?.some(t => t.name === "transferSubtitle")).toBe(run === "first");
            const batch = [
              ...(run === "first" ? [
                [call("viewResourceSnapshot", {})],
                [call("transferCandidate", { snapshotId: "s1", candidateId: "s1-1" })],
                [call("flattenMovie", {})],
              ] : [[call("inspectTargetDir", {})]]),
              [call("markObtained", { episodes: [{ code: "MOVIE", videoFileIds: ["new"] }] })],
              [call("finish", {})],
            ][i++]!;
            if (i === 5 && run === "first") {
              const raw = JSON.stringify(prompt.filter(message => message.role === "tool"));
              expect(raw).not.toContain("opaque");
              const id = Number(/\[(\d+)\] Show WEB-DL/.exec(raw)?.[1]);
              expect(id).toBeGreaterThan(0);
              batch.unshift(call("transferSubtitle", { candidateId: id }));
            }
            return { content: batch, finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [] };
          },
        });
        const result = await runMovieAcquisitionV2AndPersist({
          repository, model, agentMemory: false, categoryParentId: "movies",
          title: { id: "tmdb_movie_17", type: "movie", tmdbId: 17, year: 2024, title: "Show", originalTitle: "Show",
            aliases: [], originCountries: ["US"], releaseDate: "2024-01-01" },
          resourceProvider: { search: async ({ keyword }) => ({
            id: `raw-${run}`, keyword, provider: "pansou", createdAt: now,
            candidates: [{ id: "video", snapshotId: `raw-${run}`, index: 0, title: "Show WEB-DL 内嵌中字", source: "pansou", type: "magnet",
              providerPayload: { url: `magnet:?xt=urn:btih:${"d".repeat(40)}` } }],
          }) },
          storage,
          subtitleConfig: { connectors: [{ baseUrl: "http://127.0.0.1:7878/connector", connectorId: "isolated", configRev: 1, fetchImpl }] },
          preferredLanguage: "中文", workflowRun: { id: run, startedAt: now, finishedAt: null }, now: () => now,
        });
        expect(result.status).toBe("succeeded");
        expect((await repository.getWorkflowRunSnapshot(run))?.workflowRun.status).toBe("succeeded");
        const rows = await repository.listLocalSubtitles({ accountId: "acct_default", tmdbId: 17, mediaType: "movie" });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.source).toBe("connector");
        expect(await readFile(path.join(dir, "subtitles", rows[0]!.storageKey), "utf8")).toBe(text("这是字幕"));
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      } finally {
        repository.close();
      }
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
