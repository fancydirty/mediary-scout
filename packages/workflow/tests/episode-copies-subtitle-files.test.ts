import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryWorkflowRepository,
  createSqliteWorkflowRepository,
  type WorkflowRepository,
} from "../src/index.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("episode_copies — subtitle_files, binding_source & upsertIndexedEpisodeCopies (§2.2)", () => {
  it("runs idempotent SQLite migrations when reopening an existing database file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mediary-epcopy-mig-"));
    tmpDirs.push(dir);
    const dbFile = path.join(dir, "state.db");

    const repo1 = createSqliteWorkflowRepository({ path: dbFile });
    await repo1.upsertEpisodeCopies([
      {
        trackedSeasonId: "ts_1",
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["180000000000000001"],
        sizeBytes: 1_500_000_000,
        quality: "1080p",
        runId: "r1",
        recordedAt: "2026-12-01T00:00:00.000Z",
        subtitleFiles: [{ fileId: "180000000000000002", name: "ep01.sc.ass", sizeBytes: 80_000 }],
        bindingSource: "agent",
      },
    ]);

    // Reopen same SQLite DB -> migrations are idempotent and persisted columns survive intact
    const repo2 = createSqliteWorkflowRepository({ path: dbFile });
    const rows = await repo2.listEpisodeCopies("ts_1");
    expect(rows).toEqual([
      {
        trackedSeasonId: "ts_1",
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["180000000000000001"],
        sizeBytes: 1_500_000_000,
        quality: "1080p",
        runId: "r1",
        recordedAt: "2026-12-01T00:00:00.000Z",
        subtitleFiles: [{ fileId: "180000000000000002", name: "ep01.sc.ass", sizeBytes: 80_000 }],
        bindingSource: "agent",
      },
    ]);
  });

  it("enforces identical upsertEpisodeCopies 3-field rules and upsertIndexedEpisodeCopies healing/tombstone invariants across InMemory and SQLite", async () => {
    const engines: Array<{ name: string; create: () => WorkflowRepository }> = [
      { name: "in-memory", create: () => new InMemoryWorkflowRepository() },
      { name: "sqlite", create: () => createSqliteWorkflowRepository({ path: ":memory:" }) },
    ];

    for (const engine of engines) {
      const repo = engine.create();

      // 1. Seed initial bound copy on S01E01
      await repo.upsertEpisodeCopies!([
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E01",
          storageId: "cs_115",
          fileIds: ["vid_old"],
          sizeBytes: 1_000_000_000,
          quality: "1080p",
          runId: "r1",
          recordedAt: "2026-12-01T00:00:00.000Z",
          subtitleFiles: [{ fileId: "sub_old", name: "ep01_old.ass", sizeBytes: 70_000 }],
          bindingSource: "agent",
        },
      ]);

      // 2. Upsert with EMPTY fileIds (unknown fact) -> must NOT clobber fileIds, subtitleFiles, or bindingSource!
      await repo.upsertEpisodeCopies!([
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E01",
          storageId: "cs_115",
          fileIds: [],
          sizeBytes: null,
          quality: null,
          runId: "r2",
          recordedAt: "2026-12-01T01:00:00.000Z",
          subtitleFiles: [],
          bindingSource: null,
        },
      ]);
      let e01 = (await repo.listEpisodeCopies!("ts_g00_s1")).find((c) => c.episodeCode === "S01E01")!;
      expect(e01.fileIds, `${engine.name} preserve fileIds`).toEqual(["vid_old"]);
      expect(e01.subtitleFiles, `${engine.name} preserve subtitleFiles`).toEqual([
        { fileId: "sub_old", name: "ep01_old.ass", sizeBytes: 70_000 },
      ]);
      expect(e01.bindingSource, `${engine.name} preserve bindingSource`).toBe("agent");

      // 3. Upsert with SAME fileIds and empty subtitleFiles -> preserves existing subtitleFiles & bindingSource;
      //    upserting non-empty subtitleFiles updates them!
      await repo.upsertEpisodeCopies!([
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E01",
          storageId: "cs_115",
          fileIds: ["vid_old"],
          sizeBytes: 1_000_000_000,
          quality: "1080p",
          runId: "r2b",
          recordedAt: "2026-12-01T01:30:00.000Z",
          subtitleFiles: [],
          bindingSource: null,
        },
      ]);
      e01 = (await repo.listEpisodeCopies!("ts_g00_s1")).find((c) => c.episodeCode === "S01E01")!;
      expect(e01.subtitleFiles).toHaveLength(1);
      expect(e01.bindingSource).toBe("agent");

      // 4. Upsert with NEW different video fileIds and empty subtitleFiles -> MUST clear old subtitleFiles
      //    and replace bindingSource so old video's subtitles never attach to the replacement video!
      await repo.upsertEpisodeCopies!([
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E01",
          storageId: "cs_115",
          fileIds: ["vid_new_4k"],
          sizeBytes: 4_000_000_000,
          quality: "4K",
          runId: "r3",
          recordedAt: "2026-12-01T02:00:00.000Z",
          subtitleFiles: [],
          bindingSource: "explicit_name",
        },
      ]);
      e01 = (await repo.listEpisodeCopies!("ts_g00_s1")).find((c) => c.episodeCode === "S01E01")!;
      expect(e01.fileIds, `${engine.name} replaced video`).toEqual(["vid_new_4k"]);
      expect(e01.subtitleFiles ?? [], `${engine.name} cleared stale subtitles`).toEqual([]);
      expect(e01.bindingSource, `${engine.name} updated bindingSource`).toBe("explicit_name");

      // 5. upsertIndexedEpisodeCopies:
      //    - S01E01: present with non-empty fileIds -> SKIPPED
      //    - S01E02: present with empty fileIds=[] -> HEALED!
      //    - S01E03: missing_on_drive tombstone (even with empty fileIds) -> NEVER resurrected!
      //    - S01E04: absent -> INSERTED!
      await repo.upsertEpisodeCopies!([
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E02",
          storageId: "cs_115",
          fileIds: [],
          sizeBytes: 1_100_000_000,
          quality: "1080p",
          runId: "r_legacy",
          recordedAt: "2026-11-01T00:00:00.000Z",
          bindingSource: "legacy",
        },
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E03",
          storageId: "cs_115",
          fileIds: [],
          sizeBytes: null,
          quality: "1080p",
          runId: "r_tomb",
          recordedAt: "2026-11-01T00:00:00.000Z",
          fileStatus: "missing_on_drive",
          verifiedAt: "2026-11-05T00:00:00.000Z",
        },
      ]);

      const changed = await repo.upsertIndexedEpisodeCopies!([
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E01",
          storageId: "cs_115",
          fileIds: ["should_not_overwrite"],
          sizeBytes: 999,
          quality: "720p",
          runId: "backfill",
          recordedAt: "2026-12-02T00:00:00.000Z",
          bindingSource: "directory_mapper",
        },
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E02",
          storageId: "cs_115",
          fileIds: ["vid_e02_healed"],
          sizeBytes: null, // COALESCE preserves 1_100_000_000
          quality: null, // COALESCE preserves "1080p"
          runId: "backfill",
          recordedAt: "2026-12-02T00:00:00.000Z",
          verifiedAt: "2026-12-02T00:00:00.000Z",
          subtitleFiles: [{ fileId: "sub_e02", name: "g00_02.sc.ass", sizeBytes: 82_000 }],
          bindingSource: "directory_mapper",
        },
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E03",
          storageId: "cs_115",
          fileIds: ["should_not_resurrect"],
          sizeBytes: 1_200_000_000,
          quality: "1080p",
          runId: "backfill",
          recordedAt: "2026-12-02T00:00:00.000Z",
          bindingSource: "directory_mapper",
        },
        {
          trackedSeasonId: "ts_g00_s1",
          episodeCode: "S01E04",
          storageId: "cs_115",
          fileIds: ["vid_e04_new"],
          sizeBytes: 1_300_000_000,
          quality: "1080p",
          runId: "backfill",
          recordedAt: "2026-12-02T00:00:00.000Z",
          verifiedAt: "2026-12-02T00:00:00.000Z",
          subtitleFiles: [{ fileId: "sub_e04", name: "g00_04.sc.ass", sizeBytes: 84_000 }],
          bindingSource: "directory_mapper",
        },
      ]);

      expect(changed, `${engine.name} healed E02 + inserted E04 = 2`).toBe(2);

      const finalByCode = new Map(
        (await repo.listEpisodeCopies!("ts_g00_s1")).map((c) => [c.episodeCode, c]),
      );
      expect(finalByCode.get("S01E01")?.fileIds).toEqual(["vid_new_4k"]);
      expect(finalByCode.get("S01E02")).toMatchObject({
        fileIds: ["vid_e02_healed"],
        sizeBytes: 1_100_000_000,
        quality: "1080p",
        bindingSource: "directory_mapper",
        subtitleFiles: [{ fileId: "sub_e02", name: "g00_02.sc.ass", sizeBytes: 82_000 }],
      });
      expect(finalByCode.get("S01E03")?.fileStatus).toBe("missing_on_drive");
      expect(finalByCode.get("S01E03")?.fileIds).toEqual([]);
      expect(finalByCode.get("S01E04")).toMatchObject({
        fileIds: ["vid_e04_new"],
        sizeBytes: 1_300_000_000,
        bindingSource: "directory_mapper",
      });
    }
  });
});
