import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID, readLocalSubtitleFile, resolveLocalSubtitleFilePath,
  saveLocalSubtitleFile, SqliteWorkflowRepository,
} from "@media-track/workflow";
import { RepositorySyncAdapter } from "./repository-adapter";

vi.mock("server-only", () => ({}));
let dir: string, sql: Database.Database;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mediary-legacy-srt-"));
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", dir);
  sql = new Database(":memory:");
});
afterEach(async () => {
  sql.close();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const repo = new SqliteWorkflowRepository(sql);
  const { subtitle } = await saveLocalSubtitleFile({ repository: repo, accountId: DEFAULT_ACCOUNT_ID,
    tmdbId: 42, mediaType: "movie", seasonNumber: 0, episodeCode: "MOVIE", source: "upload", fileName: "old.srt",
    rawBytes: new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\n影院旧字幕\n") });
  const { sha256, storageKey } = subtitle;
  const rootDir = join(dir, "cinemas", "cinema_" + "a".repeat(32), "subtitles");
  const bytes = await readLocalSubtitleFile({ storageKey });
  const adapter = new RepositorySyncAdapter(repo, DEFAULT_ACCOUNT_ID, "old-host", { rootDir });
  const checkpoint = await adapter.loadCheckpoint();
  return { repo, sha256, storageKey, rootDir, bytes, adapter, checkpoint };
}

it("repairs missing and corrupt partition files on read without moving the old copy", async () => {
  const { adapter, rootDir, storageKey, bytes, sha256 } = await fixture();
  const path = resolveLocalSubtitleFilePath(rootDir, storageKey);
  expect(await adapter.readBlob(sha256)).toEqual(bytes);
  expect(await readFile(path)).toEqual(bytes);
  await writeFile(path, Buffer.alloc(bytes!.length, 42));
  expect(await adapter.hasBlob(sha256)).toBe(true);
  expect(await readFile(path)).toEqual(bytes);
  expect(await readLocalSubtitleFile({ storageKey })).toEqual(bytes);
});

it("repairs on remote apply even without a blob candidate, before changing the cursor", async () => {
  const { adapter, rootDir, storageKey, bytes, checkpoint } = await fixture();
  const before = (await adapter.listDirtyRecords()).find(r => r.coll === "subtitle")!;
  const envelope = { ...before.envelope, payload: { ...before.envelope.payload as object, title: "修订" } };
  await adapter.applyRemoteBatch({ records: [{
    ...before, envelope, expectedLocalHash: before.localHash, remoteRev: 1,
  }], blobs: [], checkpoint: { ...checkpoint, cursor: 1 }, workspaceConflicts: [] });
  expect(await readLocalSubtitleFile({ rootDir, storageKey })).toEqual(bytes);
});

it("does not borrow from legacy storage for unrelated paths, invalid lengths or a different digest", async () => {
  const { repo, adapter, sha256, bytes, rootDir, storageKey } = await fixture();
  const unrelated = new RepositorySyncAdapter(repo, DEFAULT_ACCOUNT_ID, "host", { rootDir: join(dir, "unrelated", "subtitles") });
  await unrelated.loadCheckpoint();
  expect(await unrelated.readBlob(sha256)).toBeNull();
  sql.prepare("UPDATE local_subtitles SET size_bytes=size_bytes+1").run();
  await adapter.loadCheckpoint();
  expect(await adapter.readBlob(sha256)).toBeNull();
  sql.prepare("UPDATE local_subtitles SET size_bytes=size_bytes-1").run();
  await writeFile(resolveLocalSubtitleFilePath(join(dir, "subtitles"), storageKey), Buffer.alloc(bytes!.length, 42));
  await adapter.loadCheckpoint();
  expect(await adapter.readBlob(sha256)).toBeNull();
  expect(await readLocalSubtitleFile({ rootDir, storageKey })).toBeNull();
});
