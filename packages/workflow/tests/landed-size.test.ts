import { describe, expect, it } from "vitest";
import type { VerifiedFile } from "../src/index.js";
import { getCachedLandedVideos, readLandedSize, readLandedVideos } from "../src/acquisition-v2/landed-size.js";

const MB = 1024 * 1024;

function file(id: string, sizeBytes: number): VerifiedFile {
  return { id, providerFileId: id, storageDirectoryId: "d", name: `${id}.mkv`, sizeBytes, episodeCode: null };
}

describe("readLandedSize", () => {
  it("sums video bytes and counts across all landing dirs", async () => {
    const byDir: Record<string, VerifiedFile[]> = {
      d1: [file("a", 410 * MB), file("b", 410 * MB)],
      d2: [file("c", 380 * MB)],
    };
    const executor = { listVideoFiles: async (dir: string) => byDir[dir] ?? [] };
    expect(await readLandedSize(executor, ["d1", "d2"])).toEqual({
      fileCount: 3,
      totalBytes: (410 + 410 + 380) * MB,
    });
  });

  it("skips empty directory ids", async () => {
    const executor = { listVideoFiles: async () => [file("a", 100 * MB)] };
    expect(await readLandedSize(executor, ["", "d1"])).toEqual({ fileCount: 1, totalBytes: 100 * MB });
  });

  it("returns undefined when no videos are found (omit, never a 0-byte line)", async () => {
    const executor = { listVideoFiles: async () => [] as VerifiedFile[] };
    expect(await readLandedSize(executor, ["d1"])).toBeUndefined();
  });

  it("returns undefined on ANY read failure — a heavy run's budget must not fail the size", async () => {
    const executor = {
      listVideoFiles: async () => {
        throw new Error("PAN115_RATE_LIMIT: API call budget exhausted before listItems");
      },
    };
    expect(await readLandedSize(executor, ["d1"])).toBeUndefined();
  });

  it("filters out 0-byte .mkv stubs from readLandedVideos, readLandedSize, and cached listings", async () => {
    const stubOnly = { listVideoFiles: async () => [file("zero_stub", 0)] };
    expect(await readLandedSize(stubOnly, ["d_zero"])).toBeUndefined();
    const stubScan = await readLandedVideos(stubOnly, ["d_zero"]);
    expect(stubScan).toEqual({ fileCount: 0, totalBytes: 0, filesByDir: { d_zero: [] } });
    expect(getCachedLandedVideos(stubOnly, "d_zero")).toEqual([]);

    const mixed = { listVideoFiles: async () => [file("zero_stub", 0), file("real_feature", 250 * MB)] };
    expect(await readLandedSize(mixed, ["d_mix"])).toEqual({ fileCount: 1, totalBytes: 250 * MB });
    expect(getCachedLandedVideos(mixed, "d_mix")?.map((f) => f.id)).toEqual(["real_feature"]);
  });

  it("tracks exact size of newly obtained episodes separately from whole-season total", async () => {
    const files: VerifiedFile[] = [
      { id: "f1", providerFileId: "f1", storageDirectoryId: "d1", name: "S02E01.mkv", sizeBytes: 1700 * MB, episodeCode: "S02E01" },
      { id: "f2", providerFileId: "f2", storageDirectoryId: "d1", name: "S02E02.mkv", sizeBytes: 1800 * MB, episodeCode: "S02E02" },
      { id: "f4", providerFileId: "f4", storageDirectoryId: "d1", name: "S02E04.mkv", sizeBytes: 680 * MB, episodeCode: "S02E04" },
    ];
    const executor = { listVideoFiles: async () => files };
    expect(
      await readLandedSize(executor, ["d1"], {
        episodeCodes: ["S02E04"],
        fileIds: ["cs_115::f4"],
      }),
    ).toEqual({
      fileCount: 3,
      totalBytes: (1700 + 1800 + 680) * MB,
      newlyFileCount: 1,
      newlyBytes: 680 * MB,
    });
  });
});
