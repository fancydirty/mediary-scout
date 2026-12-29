import { describe, it, expect, vi } from "vitest";
import fc from "fast-check";
import { createEpisodeStates, type EpisodeCopy, type PackageTreeFile } from "../src/domain.js";
import type { ConnectedStorage } from "../src/account-credentials.js";
import type { TrackedSeasonState } from "../src/repository.js";
import {
  planLibraryCalibration,
  selectCalibrationGroups,
  type CalibrationReader,
} from "../src/library-calibration.js";

const now = "2026-12-15T03:00:00.000Z";
const old = "2026-09-04T13:50:00.000Z";
const accountId = "owner";
function drive(id: string): ConnectedStorage {
  return {
    id,
    accountId,
    provider: "pan115",
    providerUid: id,
    label: id,
    createdAt: old,
    status: "active",
    rootCid: "root",
    moviesCid: "movies",
    tvCid: "tv",
    animeCid: "anime",
    frozenAt: null,
    frozenReason: null,
    payload: {},
  };
}
function season(id: string, max = 3): TrackedSeasonState {
  const title = {
    id: "tmdb_tv_42",
    tmdbId: 42,
    type: "tv" as const,
    title: "春雨",
    originalTitle: "Rain",
    year: 2026,
    aliases: [],
  };
  const row = {
    id: title.id + "_s1",
    mediaTitleId: title.id,
    seasonNumber: 1,
    storageDirectoryId: id + "-old",
    totalEpisodes: max,
    latestAiredEpisode: max,
    latestAiredSource: "metadata" as const,
    qualityPreference: "4K",
    status: "active" as const,
  };
  const episodes = createEpisodeStates({ ...row, trackedSeasonId: row.id }).map((ep) => ({
    ...ep,
    obtained: true,
  }));
  return { accountId, connectedStorageId: id, season: row, title, episodes };
}
function copy(storageId: string, episodeCode: string, ...fileIds: string[]): EpisodeCopy {
  return {
    trackedSeasonId: "tmdb_tv_42_s1",
    storageId,
    episodeCode,
    fileIds,
    recordedAt: old,
    sizeBytes: 1000,
    runId: "prior",
    quality: "4K",
  };
}
const video = (providerFileId: string, name: string): PackageTreeFile => ({
  providerFileId,
  path: name + ".mkv",
  sizeBytes: 800_000_000,
});
function reader(
  files: PackageTreeFile[],
  probe: CalibrationReader["probeInventoryFile"] = async () => "unknown",
): CalibrationReader {
  return {
    listChildDirectories: async (id) =>
      id === "tv"
        ? [{ name: "春雨 (2026) {tmdb-42}", id: "show" }]
        : id === "show"
          ? [{ name: "Season 01", id: "real" }]
          : [],
    listTree: async ({ directoryId }) => {
      expect(directoryId).toBe("real");
      return files;
    },
    probeInventoryFile: probe,
  };
}
const base = {
  accountId,
  now,
  delayMs: 0,
  states: [season("a")],
  storages: [drive("a")],
  copies: [] as EpisodeCopy[],
};
const changes = (result: Awaited<ReturnType<typeof planLibraryCalibration>>) =>
  result.updates.flatMap((u) => u.copies);

describe("library calibration", () => {
  it("repairs the folder and uses the actual drive for a cross-drive landing without inventing new episodes", async () => {
    const first = reader([video("a1", "S01E01"), video("extra", "S01E04")]);
    const other = reader([video("b2", "Rain - 02"), video("b3", "S01E03")]);
    const run = await planLibraryCalibration({
      ...base,
      storages: [drive("a"), drive("b")],
      copies: [copy("a", "S01E02"), copy("a", "S01E03")],
      createReader: (s) => (s.id === "a" ? first : other),
      mapper: async (input) => {
        expect(input.files.map((v) => v.id)).toContain("b2");
        return [
          { episodeCode: "S01E02", videoFileIds: ["b2"], subtitleFileIds: [] },
          { episodeCode: "S01E04", videoFileIds: ["extra"], subtitleFileIds: [] },
        ];
      },
    });
    expect(run.updates.map((u) => [u.storageId, u.directoryId]).sort()).toEqual([
      ["a", "real"],
      ["b", "real"],
    ]);
    expect(
      changes(run)
        .map((c) => [c.storageId, c.episodeCode, c.fileIds])
        .sort(),
    ).toEqual([
      ["a", "S01E01", ["a1"]],
      ["b", "S01E02", ["b2"]],
      ["b", "S01E03", ["b3"]],
    ]);
    expect(run.summary.unresolved).toBe(0);
  });

  it("requires file-level proof before retiring a copy and keeps other versions intact", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("missing", "present", "unknown", "timeout"),
        fc.boolean(),
        async (outcome, sibling) => {
          const ids = sibling ? ["one", "two"] : ["one"];
          const copies = [copy("a", "S01E01", ...ids)];
          const probe = vi.fn(async ({ fileId }: { fileId: string }) => {
            expect(fileId).toBe("one");
            if (outcome === "timeout") throw new Error("transient");
            return outcome as "missing" | "present" | "unknown";
          });
          const run = await planLibraryCalibration({
            ...base,
            states: [season("a", 1)],
            copies,
            createReader: () => reader(sibling ? [video("two", "renamed")] : [], probe),
          });
          expect(probe).toHaveBeenCalledTimes(1);
          const delta = changes(run);
          if (outcome !== "missing") expect(delta).toEqual([]);
          else {
            expect(delta).toHaveLength(1);
            expect(delta[0]!.fileStatus).toBe(sibling ? "present" : "missing_on_drive");
            expect(delta[0]!.fileIds).toEqual(sibling ? ["two"] : ["one"]);
            expect(delta[0]!.recordedAt).toBe(old);
            expect(run.summary.removedFiles).toBe(1);
          }
          expect(copies[0]!.fileIds).toEqual(ids);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("keeps a multipart binding missing until every part has independently returned", async () => {
    const original = { ...copy("a", "S01E01", "one", "two"), bindingSource: "agent" as const };
    const run = async (current: EpisodeCopy, files: string[], missing: string) => changes(await planLibraryCalibration({
      ...base, states: [season("a", 1)], copies: [current],
      createReader: () => reader(files.map(id => video(id, "S01E01." + id)),
        async ({ fileId }) => fileId === missing ? "missing" : "present"),
    }));
    expect(await run(original, ["one"], "two")).toMatchObject([{ fileStatus: "missing_on_drive", fileIds: ["one", "two"] }]);
    const lost = { ...original, fileStatus: "missing_on_drive" as const };
    expect(await run(lost, ["one"], "two")).toEqual([]);
    expect(await run(lost, ["one", "two"], "two")).toEqual([]);
    expect(await run(lost, ["one", "two"], "")).toMatchObject([{ fileStatus: "present", fileIds: ["one", "two"] }]);
  });

  it("does not scan roots, ambiguous folders, unknown titles or frozen devices", async () => {
    for (const listing of [
      [{ id: "movies", name: "spring {tmdb-42}" }],
      [
        { id: "a1", name: "A {tmdb-42}" },
        { id: "a2", name: "B {tmdb-42}" },
      ],
    ]) {
      const r = reader([]);
      r.listChildDirectories = async (id) => (id === "tv" ? listing : []);
      const scan = vi.spyOn(r, "listTree");
      const issue = vi.spyOn(r, "probeInventoryFile");
      const run = await planLibraryCalibration({
        ...base,
        storages: [drive("a"), { ...drive("b"), status: "frozen" }],
        copies: [copy("a", "S01E01", "one")],
        createReader: (s) => {
          expect(s.id).toBe("a");
          return r;
        },
      });
      expect(scan).not.toHaveBeenCalled();
      expect(issue).not.toHaveBeenCalled();
      expect(run.updates).toEqual([]);
      expect(run.summary.uncertain).toBeGreaterThan(0);
    }
  });

  it("separates alternate seasons only with explicit TMDB support and keeps confirmed same-number files", async () => {
    const files = [
      video("original", "Rain S01E01"),
      video("other", "Rain Season II - 01"),
      video("next", "Rain S02E02"),
    ];
    const original = copy("a", "S01E01", "original", "other");
    const mock = vi.fn(
      async () =>
        new Map([
          ["S02E01", "S01E02"],
          ["S02E02", "S01E03"],
        ]),
    );
    const run = await planLibraryCalibration({
      ...base,
      copies: [original],
      createReader: () => reader(files),
      aliases: mock,
      mapper: async () => [{ episodeCode: "S02E01", videoFileIds: ["other"], subtitleFileIds: [] }],
    });
    expect(
      changes(run)
        .map((c) => [c.episodeCode, c.fileIds])
        .sort(),
    ).toEqual([
      ["S01E01", ["original"]],
      ["S01E02", ["other"]],
      ["S01E03", ["next"]],
    ]);
    expect(original.fileIds).toEqual(["original", "other"]);
    expect(mock).toHaveBeenCalledTimes(1);
    const noProof = await planLibraryCalibration({
      ...base,
      copies: [original],
      createReader: () => reader(files),
      aliases: async () => new Map(),
      mapper: async () => [{ episodeCode: "S02E01", videoFileIds: ["other"], subtitleFileIds: [] }],
    });
    expect(changes(noProof)).toEqual([]);
  });

  it("skips a busy run, keeps a failed drive unchanged and does not emit phantom success", async () => {
    const r = reader([]);
    r.listChildDirectories = async () => {
      throw new Error("internal token must not leak");
    };
    const failed = await planLibraryCalibration({
      ...base,
      createReader: () => r,
      copies: [copy("a", "S01E01", "keep")],
    });
    expect(failed.updates).toEqual([]);
    expect(failed.summary.uncertain).toBeGreaterThan(0);
    expect(JSON.stringify(failed)).not.toContain("internal token");
    const busy = await planLibraryCalibration({
      ...base,
      createReader: () => r,
      busy: new Set(["tmdb_tv_42_s1"]),
    });
    expect(busy.updates).toEqual([]);
    expect(busy.summary.checked).toBe(0);
  });

  it("rotates completed seasons without starving them while prioritizing ongoing titles", () => {
    const list = Array.from({ length: 23 }, (_, i) => {
      const row = season("a");
      row.title = { ...row.title, id: "t" + i, tmdbId: 100 + i };
      row.season = {
        ...row.season,
        status: i > 4 ? "completed" : "active",
        id: "s" + i,
        mediaTitleId: row.title.id,
      };
      return row;
    });
    const all = new Set<string>();
    for (let day = 0; day < 21; day++) {
      const selected = selectCalibrationGroups(list, { day, limit: 6 });
      expect(selected.length).toBeLessThanOrEqual(6);
      expect(selected.some((group) => group[0]?.season.status === "active")).toBe(true);
      for (const group of selected) all.add(group[0]!.season.id);
    }
    expect(all.size).toBe(23);
  });
});

it("repairs only borrowed directories corroborated by another drive, never an ambiguous absence", async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), async (confirmed, listed) => {
      const a = season("a", 1),
        b = season("b", 1);
      a.season.storageDirectoryId = confirmed ? "real" : "my-renamed-folder";
      b.season.storageDirectoryId = "real";
      const r = reader([]);
      r.listChildDirectories = async () => {
        if (!listed) throw new Error("connection interrupted");
        return [];
      };
      const run = await planLibraryCalibration({
        ...base,
        states: [a, b],
        storages: [drive("a"), drive("b")],
        copies: [copy("b", "S01E01", "right")],
        createReader: (d) => (d.id === "a" ? r : reader([video("right", "S01E01")])),
      });
      expect(run.updates).toEqual(
        confirmed && listed ? [{ seasonId: a.season.id, storageId: "a", directoryId: "", copies: [] }] : [],
      );
      expect(run.summary.unresolved).toBe(0);
    }),
    { numRuns: 12 },
  );
});

it("does not let a directory listing alone resurrect a tombstone; a restored, independently confirmed ID is playable", async () => {
  const prior = { ...copy("a", "S01E01", "back"), fileStatus: "missing_on_drive" as const, verifiedAt: old };
  for (const verdict of ["present", "unknown", "missing"] as const) {
    const run = await planLibraryCalibration({
      ...base,
      states: [season("a", 1)],
      copies: [prior],
      createReader: () => reader([video("back", "S01E01")], async () => verdict),
    });
    if (verdict === "present") expect(changes(run)).toMatchObject([{ fileStatus: "present", fileIds: ["back"] }]);
    else expect(changes(run)).toEqual([]);
  }
});

it("a stale old drive receipt is not an unindexed episode when another drive already has playback", async () => {
  const { countUnindexedSeasonsFromLoadedData } = await import("../src/virtual-emby-backfill.js");
  const a = season("a", 1),
    b = season("b", 1);
  const count = (rows: EpisodeCopy[]) =>
    countUnindexedSeasonsFromLoadedData([a, b], [drive("a"), drive("b")], rows).unindexedSeasons;
  expect(count([copy("b", "S01E01", "live")])).toBe(0);
  expect(count([])).toBe(1);
  expect(count([{ ...copy("b", "S01E01", "prior"), fileStatus: "missing_on_drive" }])).toBe(0);
});

it("does not claim a film from its size alone; the mapper must recognize the feature", async () => {
  const movie = season("a", 1);
  movie.title.type = "movie";
  movie.season.status = "completed";
  const files = [video("wrong", "Another Film 1998")];
  const createReader = () => ({
    ...reader(files),
    listChildDirectories: async (id: string) =>
      id === "movies" ? [{ id: "real", name: "春雨 (2026) {tmdb-42}" }] : [],
  });
  const opts = { ...base, states: [movie], createReader };
  const blind = await planLibraryCalibration(opts);
  expect(changes(blind)).toEqual([]);
  expect(blind.summary.unresolved).toBe(1);
  files.push(video("correct", "Rain.2026.Special.Edition"));
  const checked = await planLibraryCalibration({
    ...opts,
    mapper: async (request) => {
      expect(request.mediaType).toBe("movie");
      return [{ episodeCode: "S01E01", videoFileIds: ["correct"], subtitleFileIds: [] }];
    },
  });
  expect(changes(checked)).toMatchObject([{ fileIds: ["correct"] }]);
});

it("does not poach another title's legacy IDs or attribute compound episode ranges to the first episode", async () => {
  const other = season("a", 1);
  other.title = { ...other.title, id: "other", tmdbId: 99 };
  other.season = { ...other.season, id: "other_s1", mediaTitleId: "other" };
  other.episodes[0]!.verifiedFileIds = ["held"];
  const run = await planLibraryCalibration({
    ...base,
    states: [season("a", 2), other],
    scope: { tmdbId: 42, mediaType: "tv" },
    createReader: () => reader([video("held", "Rain.S01E01"), video("range", "Rain.S01E02-03")]),
  });
  expect(changes(run)).toEqual([]);
  expect(run.summary.unresolved).toBe(2);
});

it("relinks a moved episode on another managed drive only after independent confirmation", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom("present", "unknown", "missing"), async (evidence) => {
      const gone = copy("a", "S01E01", "old");
      const a = reader([], async () => "missing");
      const b = reader([video("moved", "Rain.S01E01")], async () => evidence);
      const result = await planLibraryCalibration({
        ...base,
        states: [season("a", 1)],
        storages: [drive("a"), drive("b")],
        copies: [gone],
        createReader: (d) => (d.id === "a" ? a : b),
      });
      expect(changes(result).find((c) => c.storageId === "a")?.fileStatus).toBe("missing_on_drive");
      const live = changes(result).filter((c) => c.fileStatus === "present");
      if (evidence === "present") expect(live).toMatchObject([{ storageId: "b", fileIds: ["moved"] }]);
      else expect(live).toEqual([]);
      expect(result.summary.unresolved).toBe(0);
    }),
    { examples: [["present"], ["unknown"], ["missing"]], numRuns: 8 },
  );
});
