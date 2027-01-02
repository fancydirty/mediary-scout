import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ASSRT_DOWNLOAD_RATE_LIMIT_MESSAGE,
  InMemoryWorkflowRepository,
  createLocalSubtitleLandingPort,
  createSqliteWorkflowRepository,
  deleteLocalSubtitleFileAndRecord,
  describeSubtitleDownloadError,
  downloadExternalSubtitleBytes,
  extractSubtitlesFromZip,
  getAssrtRateLimitCooldownUntilMsForTests,
  getSubtitleFormatSpec,
  ingestAssrtSubtitlePackage,
  ingestUploadedSubtitlePayload,
  isAssrtHost,
  isSubtitleRateLimitError,
  normalizeSubtitlePayload,
  normalizeSubtitleScopeKey,
  parseSubtitleDefaultsMap,
  readLocalSubtitleFile,
  resetAssrtDownloadThrottleForTests,
  resolveLocalSubtitleFilePath,
  resolveSubtitleTargetForFile,
  saveLocalSubtitleFile,
  SUBTITLE_DEFAULTS_SETTING_PREFIX,
  subtitleDefaultsSettingKey,
} from "../src/index.js";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediary-local-subs-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** Build a valid standard ZIP buffer (Stored or Deflate) for testing without external deps. */
function buildTestZip(entries: Array<{ name: string; data: Buffer; compress?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? zlib.deflateRawSync(entry.data) : entry.data;
    const crc = crc32(entry.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.byteLength, 18);
    localHeader.writeUInt32LE(entry.data.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.byteLength, 20);
    centralHeader.writeUInt32LE(entry.data.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + payload.byteLength;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe("local-subtitles — path safety, encoding normalization, and ZIP extraction", () => {
  it.each([false, true])("lands only the matching episode from a season pack (archive: %s)", async (archive) => {
    const repository = new InMemoryWorkflowRepository();
    const text = "1\n00:00:01,000 --> 00:00:02,000\n你好\n";
    const parts = [{ name: "[01].srt", data: Buffer.from(text) }, { name: "[02].srt", data: Buffer.from(text) }];
    const result = await ingestAssrtSubtitlePackage({
      repository, accountId: "account", tmdbId: 42, mediaType: "tv", candidateId: 7, rootDir: await makeTempDir(),
      defaultSeasonNumber: 3, matchEpisodeCode: "S03E02",
      files: archive ? [{ filename: "season.zip", url: "https://assrt.example/season.zip" }]
        : parts.map(({ name }) => ({ filename: name, inlineText: text, url: "" })),
      fetchBinary: async () => buildTestZip(parts),
    });
    expect(result).toMatchObject({ status: "succeeded", landedCount: 1, skippedCount: 1, episodes: ["S03E02"], landedFilenames: ["[02].srt"] });
  });
  it("rejects path traversal storage keys", () => {
    expect(() => resolveLocalSubtitleFilePath("/tmp/subs", "../etc/passwd")).toThrow(/LOCAL_SUBTITLE_INVALID_KEY/);
    expect(() => resolveLocalSubtitleFilePath("/tmp/subs", "/etc/passwd")).toThrow(/LOCAL_SUBTITLE_INVALID_KEY/);
    expect(() => resolveLocalSubtitleFilePath("/tmp/subs", "a\\b.srt")).toThrow(/LOCAL_SUBTITLE_INVALID_KEY/);
    expect(resolveLocalSubtitleFilePath("/tmp/subs", "abc/movie_1/movie/lsub_1.srt")).toBe(
      path.resolve("/tmp/subs", "abc", "movie_1", "movie", "lsub_1.srt"),
    );
  });

  it("normalizes UTF-16LE, UTF-16BE, and GB18030 text subtitles to BOM-less UTF-8 and rejects HTML error pages", () => {
    const srtSpec = getSubtitleFormatSpec("srt")!;
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n你好世界\n", "utf16le")]);
    expect(normalizeSubtitlePayload(utf16le, srtSpec).toString("utf8")).toContain("你好世界");

    const utf16beChars = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n测试\n", "utf16le");
    for (let i = 0; i < utf16beChars.length; i += 2) {
      const tmp = utf16beChars[i]!;
      utf16beChars[i] = utf16beChars[i + 1]!;
      utf16beChars[i + 1] = tmp;
    }
    const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16beChars]);
    expect(normalizeSubtitlePayload(utf16be, srtSpec).toString("utf8")).toContain("测试");

    // Raw GB18030 bytes for "中文" = 0xD6 0xD0 0xCE 0xC4
    const gbBytes = Buffer.from([0x31, 0x0a, 0xd6, 0xd0, 0xce, 0xc4, 0x0a]);
    expect(normalizeSubtitlePayload(gbBytes, srtSpec).toString("utf8")).toBe("1\n中文\n");

    expect(() =>
      normalizeSubtitlePayload(Buffer.from("<!DOCTYPE html><html><body>502</body></html>"), srtSpec),
    ).toThrow(/HTML/);
    expect(() => normalizeSubtitlePayload(Buffer.alloc(0), srtSpec)).toThrow(/empty/i);
  });

  it("extracts valid subtitles from compressed ZIP while skipping __MACOSX, AppleDouble, readme, and trailers", () => {
    const zip = buildTestZip([
      { name: "Show.S01/Show.S01E01.chs.ass", data: Buffer.from("[Script Info]\nTitle: E01\n"), compress: true },
      { name: "Show.S01/Show.S01E02.chs.srt", data: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nE02\n"), compress: false },
      { name: "__MACOSX/Show.S01/._Show.S01E01.chs.ass", data: Buffer.from("junk"), compress: false },
      { name: "Show.S01/._Show.S01E02.chs.srt", data: Buffer.from("junk"), compress: false },
      { name: "Show.S01/README.txt", data: Buffer.from("notes"), compress: false },
      { name: "Show.S01/Show.Trailer.chs.srt", data: Buffer.from("trailer"), compress: false },
    ]);

    const extracted = extractSubtitlesFromZip(zip);
    expect(extracted.map((e) => e.fileName)).toEqual(["Show.S01E01.chs.ass", "Show.S01E02.chs.srt"]);
    expect(extracted[0]!.data.toString("utf8")).toContain("Title: E01");
  });

  it("resolves movie, explicit SxxEyy, single-season fansub, and manual target overrides cleanly with confidence tiers", () => {
    expect(resolveSubtitleTargetForFile({ fileName: "The.Matrix.1999.chs.srt", mediaType: "movie" })).toEqual({
      seasonNumber: 0,
      episodeCode: "MOVIE",
      confidence: "explicit",
    });
    expect(resolveSubtitleTargetForFile({ fileName: "The.Matrix.Trailer.chs.srt", mediaType: "movie" })).toBeNull();
    expect(
      resolveSubtitleTargetForFile({
        fileName: "Breaking.Bad.S02E05.chs&eng.ass",
        mediaType: "tv",
        allowedSeasons: [1, 2],
      }),
    ).toEqual({ seasonNumber: 2, episodeCode: "S02E05", confidence: "explicit" });
    expect(
      resolveSubtitleTargetForFile({
        fileName: "[Nekomoe][Lycoris Recoil][03][CHS].ass",
        mediaType: "anime",
        defaultSeasonNumber: 1,
      }),
    ).toEqual({ seasonNumber: 1, episodeCode: "S01E03", confidence: "pattern" });
    expect(
      resolveSubtitleTargetForFile({
        fileName: "custom_manual_sub.srt",
        mediaType: "tv",
        targetSeasonNumber: 3,
        targetEpisodeCode: "S03E07",
      }),
    ).toEqual({ seasonNumber: 3, episodeCode: "S03E07", confidence: "user" });
    // Loose single numbers are rejected (never guessed as episode numbers)
    expect(
      resolveSubtitleTargetForFile({
        fileName: "03.ass",
        mediaType: "anime",
        defaultSeasonNumber: 1,
      }),
    ).toBeNull();
    expect(
      resolveSubtitleTargetForFile({
        fileName: "Show.Part2.ass",
        mediaType: "tv",
        defaultSeasonNumber: 1,
      }),
    ).toBeNull();
  });
});

describe("local-subtitles — persistence, SHA-256 deduplication, assrt & upload ingestion", () => {
  it("deduplicates identical subtitle content, reads back bytes, and removes both DB row and file on delete (InMemory + SQLite)", async () => {
    const tmpDir = await makeTempDir();
    const sqliteRepo = createSqliteWorkflowRepository({ path: path.join(tmpDir, "test.db") });
    const repos = [new InMemoryWorkflowRepository(), sqliteRepo];

    for (const [idx, repository] of repos.entries()) {
      const subsRoot = path.join(tmpDir, `subs_${idx}`);
      const content = Buffer.from("1\n00:00:01,000 --> 00:00:03,000\n你好，虚拟 Emby\n", "utf8");

      const first = await saveLocalSubtitleFile({
        repository,
        rootDir: subsRoot,
        accountId: "acct_default",
        tmdbId: 603,
        mediaType: "movie",
        seasonNumber: 0,
        episodeCode: "MOVIE",
        fileName: "The.Matrix.1999.chs&eng.srt",
        rawBytes: content,
        source: "upload",
      });
      expect(first.deduplicated).toBe(false);
      expect(first.subtitle.language).toBe("chi");
      expect(first.subtitle.title).toBe("简英双语");

      const second = await saveLocalSubtitleFile({
        repository,
        rootDir: subsRoot,
        accountId: "acct_default",
        tmdbId: 603,
        mediaType: "movie",
        seasonNumber: 0,
        episodeCode: "MOVIE",
        fileName: "The.Matrix.duplicate.srt",
        rawBytes: content,
        source: "upload",
      });
      expect(second.deduplicated).toBe(true);
      expect(second.subtitle.id).toBe(first.subtitle.id);

      // Only one file should exist on disk in that directory (dedup cleaned up the second file).
      const storedDir = path.dirname(resolveLocalSubtitleFilePath(subsRoot, first.subtitle.storageKey));
      expect(await readdir(storedDir)).toHaveLength(1);

      const diskBytes = await readLocalSubtitleFile({ rootDir: subsRoot, storageKey: first.subtitle.storageKey });
      expect(diskBytes?.toString("utf8")).toContain("你好，虚拟 Emby");

      const deleted = await deleteLocalSubtitleFileAndRecord({
        repository,
        accountId: "acct_default",
        id: first.subtitle.id,
        rootDir: subsRoot,
      });
      expect(deleted?.id).toBe(first.subtitle.id);
      expect(await readLocalSubtitleFile({ rootDir: subsRoot, storageKey: first.subtitle.storageKey })).toBeNull();
      expect(
        await repository.listLocalSubtitles!({ accountId: "acct_default", tmdbId: 603, mediaType: "movie" }),
      ).toEqual([]);
    }
  });

  it("ingests assrt whole-package ZIP archives via createLocalSubtitleLandingPort and matches all episodes", async () => {
    const tmpDir = await makeTempDir();
    const repository = new InMemoryWorkflowRepository();
    const validAss = (line: string) =>
      `[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,${line}\n`;
    const zip = buildTestZip([
      { name: "Show.S01E01.chs&eng.ass", data: Buffer.from(validAss("E01")), compress: true },
      { name: "Show.S01E02.chs&eng.ass", data: Buffer.from(validAss("E02")), compress: true },
      { name: "Show.S02E01.chs&eng.ass", data: Buffer.from(validAss("S02")), compress: true },
    ]);

    const port = createLocalSubtitleLandingPort({
      repository,
      accountId: "acct_default",
      tmdbId: 1396,
      mediaType: "tv",
      allowedSeasons: [1],
      defaultSeasonNumber: 1,
      rootDir: path.join(tmpDir, "subs"),
      fetchBinary: async () => zip,
    });

    const res = await port.landAssrtFiles({
      candidateId: 888,
      files: [{ filename: "Show.S01.zip", url: "https://assrt.test/888.zip" }],
    });
    expect(res.status).toBe("succeeded");
    expect(res.landedCount).toBe(2);
    expect(res.skippedCount).toBe(1); // S02E01 outside allowedSeasons=[1]
    expect(res.episodes).toEqual(["S01E01", "S01E02"]);

    const stored = await repository.listLocalSubtitles({
      accountId: "acct_default",
      tmdbId: 1396,
      mediaType: "tv",
    });
    expect(stored.map((s) => s.episodeCode)).toEqual(["S01E01", "S01E02"]);
    expect(stored[0]!.source).toBe("assrt");
    expect(stored[0]!.sourceRef).toBe("assrt:888");
  });

  it("ingests assrt direct multi-file lists and user-uploaded ZIP bundles", async () => {
    const tmpDir = await makeTempDir();
    const repository = new InMemoryWorkflowRepository();
    const subsRoot = path.join(tmpDir, "subs");

    const assrtRes = await ingestAssrtSubtitlePackage({
      repository,
      accountId: "acct_default",
      tmdbId: 603,
      mediaType: "movie",
      candidateId: 777,
      files: [
        { filename: "Matrix.chs.srt", url: "https://assrt.test/1.srt" },
        { filename: "Matrix.eng.srt", url: "https://assrt.test/2.srt" },
      ],
      rootDir: subsRoot,
      fetchBinary: async (url) => Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\n${url}\n`),
    });
    expect(assrtRes.status).toBe("succeeded");
    expect(assrtRes.landedCount).toBe(1);
    expect(assrtRes.landedFilenames).toEqual(["Matrix.chs.srt"]);

    const validAss = (line: string) =>
      `[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,${line}\n`;
    const zipUpload = buildTestZip([
      { name: "Show.S01E05.cht.ass", data: Buffer.from(validAss("E05")), compress: true },
    ]);
    const uploadRes = await ingestUploadedSubtitlePayload({
      repository,
      accountId: "acct_default",
      tmdbId: 2000,
      mediaType: "anime",
      fileName: "bundle.zip",
      data: zipUpload,
      defaultSeasonNumber: 1,
      rootDir: subsRoot,
    });
    expect(uploadRes.status).toBe("succeeded");
    expect(uploadRes.episodes).toEqual(["S01E05"]);
  });

  it("self-heals a deduplicated subtitle whose disk file was deleted, enforces per-episode cap, and sorts S01E20 before S01E100 in SQLite", async () => {
    const tmpDir = await makeTempDir();
    const sqliteRepo = createSqliteWorkflowRepository({ path: path.join(tmpDir, "cap.db") });
    const repos = [new InMemoryWorkflowRepository(), sqliteRepo];

    for (const [idx, repository] of repos.entries()) {
      const subsRoot = path.join(tmpDir, `heal_${idx}`);
      const content = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n自愈字幕\n", "utf8");
      const first = await saveLocalSubtitleFile({
        repository,
        rootDir: subsRoot,
        accountId: "acct_default",
        tmdbId: 900,
        mediaType: "tv",
        seasonNumber: 1,
        episodeCode: "S01E20",
        fileName: "Show.S01E20.chs.srt",
        rawBytes: content,
        source: "upload",
      });
      // Simulate volume file loss while DB row remains.
      await rm(resolveLocalSubtitleFilePath(subsRoot, first.subtitle.storageKey), { force: true });
      expect(await readLocalSubtitleFile({ rootDir: subsRoot, storageKey: first.subtitle.storageKey })).toBeNull();

      // Re-saving identical content deduplicates AND restores the file on disk.
      const healed = await saveLocalSubtitleFile({
        repository,
        rootDir: subsRoot,
        accountId: "acct_default",
        tmdbId: 900,
        mediaType: "tv",
        seasonNumber: 1,
        episodeCode: "S01E20",
        fileName: "Show.S01E20.reupload.srt",
        rawBytes: content,
        source: "upload",
      });
      expect(healed.deduplicated).toBe(true);
      expect(healed.subtitle.id).toBe(first.subtitle.id);
      expect(
        (await readLocalSubtitleFile({ rootDir: subsRoot, storageKey: healed.subtitle.storageKey }))?.toString("utf8"),
      ).toContain("自愈字幕");

      // Numeric episode ordering: S01E20 must come before S01E100 (not lexicographical S01E100 < S01E20).
      await saveLocalSubtitleFile({
        repository,
        rootDir: subsRoot,
        accountId: "acct_default",
        tmdbId: 900,
        mediaType: "tv",
        seasonNumber: 1,
        episodeCode: "S01E100",
        fileName: "Show.S01E100.chs.srt",
        rawBytes: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nE100\n"),
        source: "upload",
      });
      const listed = await repository.listLocalSubtitles({
        accountId: "acct_default",
        tmdbId: 900,
        mediaType: "tv",
      });
      expect(listed.map((s) => s.episodeCode)).toEqual(["S01E20", "S01E100"]);

      // Atomic per-episode limit enforcement (max 16 distinct subtitles per episode).
      for (let i = 1; i < 16; i += 1) {
        await saveLocalSubtitleFile({
          repository,
          rootDir: subsRoot,
          accountId: "acct_default",
          tmdbId: 900,
          mediaType: "tv",
          seasonNumber: 1,
          episodeCode: "S01E20",
          fileName: `Show.S01E20.v${i}.srt`,
          rawBytes: Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\nvariant-${i}\n`),
          source: "upload",
        });
      }
      await expect(
        saveLocalSubtitleFile({
          repository,
          rootDir: subsRoot,
          accountId: "acct_default",
          tmdbId: 900,
          mediaType: "tv",
          seasonNumber: 1,
          episodeCode: "S01E20",
          fileName: "Show.S01E20.v17.srt",
          rawBytes: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nvariant-17\n"),
          source: "upload",
        }),
      ).rejects.toThrow(/LOCAL_SUBTITLE_LIMIT_REACHED/);
    }
  });

  it("skips corrupted CRC32 entries and rejects ZIP archives with more than 256 central directory entries", () => {
    const valid = buildTestZip([
      { name: "Show.S01E01.chs.srt", data: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nCRC check\n"), compress: false },
      { name: "Show.S01E02.chs.srt", data: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nIntact row\n"), compress: false },
    ]);
    // Flip a byte inside the first stored subtitle payload without updating CRC32.
    const corrupted = Buffer.from(valid);
    const payloadPos = corrupted.indexOf("CRC check");
    expect(payloadPos).toBeGreaterThan(0);
    corrupted[payloadPos] = corrupted[payloadPos]! ^ 0xff;
    // Corrupted entry must be excluded by CRC verification while intact sibling survives.
    const extracted = extractSubtitlesFromZip(corrupted);
    expect(extracted.map((e) => e.fileName)).toEqual(["Show.S01E02.chs.srt"]);

    // Exceed MAX_ZIP_CENTRAL_ENTRIES (256) — must fail explicitly instead of silently truncating.
    const manyEntries = Array.from({ length: 257 }, (_, i) => ({
      name: `Show.S01E${String(i + 1).padStart(3, "0")}.srt`,
      data: Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\n${i}\n`),
      compress: false,
    }));
    const oversizedZip = buildTestZip(manyEntries);
    expect(() => extractSubtitlesFromZip(oversizedZip)).toThrow(/LOCAL_SUBTITLE_ZIP_TOO_MANY_ENTRIES/);
  });

  it("matches folder-level episode paths in ZIP, rejects mismatched explicit episode targets, refreshes expired assrt URLs, and reports partial failures", async () => {
    const tmpDir = await makeTempDir();
    const repository = new InMemoryWorkflowRepository();
    const subsRoot = path.join(tmpDir, "subs_r2");

    // 1. Folder-level episode matching inside ZIP (S01E01/en.srt & S01E02/en.srt).
    const folderZip = buildTestZip([
      { name: "Show/S01E01/chs.srt", data: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nFolder E01\n"), compress: true },
      { name: "Show/S01E02/chs.srt", data: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nFolder E02\n"), compress: true },
    ]);
    const zipRes = await ingestUploadedSubtitlePayload({
      repository,
      accountId: "acct_default",
      tmdbId: 2020,
      mediaType: "tv",
      fileName: "folders.zip",
      data: folderZip,
      allowedSeasons: [1],
      rootDir: subsRoot,
    });
    expect(zipRes.status).toBe("succeeded");
    expect(zipRes.episodes).toEqual(["S01E01", "S01E02"]);

    // 2. Explicit targetEpisodeCode allows season 0 (S00E01) and rejects mismatched explicit episodes.
    expect(
      resolveSubtitleTargetForFile({
        fileName: "special_unlabeled.srt",
        mediaType: "tv",
        targetSeasonNumber: 0,
        targetEpisodeCode: "S00E01",
      }),
    ).toEqual({ seasonNumber: 0, episodeCode: "S00E01", confidence: "user" });
    expect(
      resolveSubtitleTargetForFile({
        fileName: "Show.S01E02.chs.srt",
        mediaType: "tv",
        targetSeasonNumber: 1,
        targetEpisodeCode: "S01E01",
      }),
    ).toBeNull();

    // 3. Direct assrt package: coalesced refreshFiles on HTTP 403 expiry + honest partial failure counts & warning.
    let refreshCalls = 0;
    const partialRes = await ingestAssrtSubtitlePackage({
      repository,
      accountId: "acct_default",
      tmdbId: 2021,
      mediaType: "tv",
      candidateId: 999,
      allowedSeasons: [1],
      files: [
        { filename: "Show.S01E01.chs.srt", url: "https://assrt.test/expired-e01.srt" },
        { filename: "Show.S01E02.chs.srt", url: "https://assrt.test/broken-e02.srt" },
        { filename: "Show.S02E01.chs.srt", url: "https://assrt.test/wrong-season.srt" },
      ],
      refreshFiles: async () => {
        refreshCalls += 1;
        return [
          { filename: "Show.S01E01.chs.srt", url: "https://assrt.test/fresh-e01.srt" },
          { filename: "Show.S01E02.chs.srt", url: "https://assrt.test/still-broken-e02.srt" },
        ];
      },
      fetchBinary: async (url) => {
        if (url.includes("expired-e01")) throw new Error("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 403");
        if (url.includes("fresh-e01")) return Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nRefreshed E01\n");
        throw new Error("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 500");
      },
      rootDir: subsRoot,
    });
    expect(refreshCalls).toBe(1);
    expect(partialRes.status).toBe("succeeded");
    expect(partialRes.landedCount).toBe(1);
    expect(partialRes.episodes).toEqual(["S01E01"]);
    // 1 prefiltered (S02E01) + 1 failed download (S01E02) = 2 skipped!
    expect(partialRes.skippedCount).toBe(2);
    expect(partialRes.warning).toBeTruthy();

    // 4. Basename explicit token beats folder token; 4-digit episode guard; folder number doesn't leak into fallback.
    expect(
      resolveSubtitleTargetForFile({
        fileName: "Show.S01E01/Show.S01E02.chs.srt",
        mediaType: "tv",
        allowedSeasons: [1],
      }),
    ).toEqual({ seasonNumber: 1, episodeCode: "S01E02", confidence: "explicit" });
    expect(
      resolveSubtitleTargetForFile({
        fileName: "OnePiece.S01E1001.chs.srt",
        mediaType: "anime",
        targetSeasonNumber: 1,
        targetEpisodeCode: "S01E1000",
      }),
    ).toBeNull();
    expect(
      resolveSubtitleTargetForFile({
        fileName: "Volume 2/English.srt",
        mediaType: "tv",
        defaultSeasonNumber: 1,
      }),
    ).toBeNull();

    // 5. Two-phase delete restores the disk file if the repository delete throws.
    const savedForDelete = await saveLocalSubtitleFile({
      repository,
      rootDir: subsRoot,
      accountId: "acct_default",
      tmdbId: 2022,
      mediaType: "movie",
      seasonNumber: 0,
      episodeCode: "MOVIE",
      fileName: "KeepMe.srt",
      rawBytes: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nMust survive DB failure\n"),
      source: "upload",
    });
    const failingDeleteRepo = Object.create(repository) as InMemoryWorkflowRepository;
    failingDeleteRepo.deleteLocalSubtitle = async () => {
      throw new Error("simulated DB outage");
    };
    await expect(
      deleteLocalSubtitleFileAndRecord({
        repository: failingDeleteRepo,
        accountId: "acct_default",
        id: savedForDelete.subtitle.id,
        rootDir: subsRoot,
      }),
    ).rejects.toThrow(/simulated DB outage/);
    const stillThere = await readLocalSubtitleFile({
      rootDir: subsRoot,
      storageKey: savedForDelete.subtitle.storageKey,
    });
    expect(stillThere?.toString("utf8")).toContain("Must survive DB failure");
  });

  it("canonicalizes subtitle default keys, scope keys, and persisted JSON maps safely", () => {
    expect(SUBTITLE_DEFAULTS_SETTING_PREFIX).toBe("subtitle_defaults:");
    expect(subtitleDefaultsSettingKey("movie", 157336)).toBe("subtitle_defaults:movie:157336");
    expect(subtitleDefaultsSettingKey("tv", 1399)).toBe("subtitle_defaults:tv:1399");

    expect(normalizeSubtitleScopeKey(1, "S01E01")).toBe("1:E01");
    expect(normalizeSubtitleScopeKey(1, "e1")).toBe("1:E01");
    expect(normalizeSubtitleScopeKey(0, "MOVIE")).toBe("0:MOVIE");

    expect(parseSubtitleDefaultsMap(null)).toEqual({});
    expect(parseSubtitleDefaultsMap("not json")).toEqual({});
    expect(parseSubtitleDefaultsMap('["array"]')).toEqual({});
    expect(
      parseSubtitleDefaultsMap(
        JSON.stringify({ "0:MOVIE": " lsub_abc ", "1:E01": 123, "": "lsub_bad", "2:E03": "" }),
      ),
    ).toEqual({ "0:MOVIE": "lsub_abc" });
  });

  it("reports ambiguous same-episode/same-language pattern collisions and unmatched loose filenames without writing them to DB", async () => {
    const tmpDir = await makeTempDir();
    const repository = new InMemoryWorkflowRepository();
    const subsRoot = path.join(tmpDir, "subs_ambig");

    // 1. Two pattern-matched CHS ASS files for E01 -> ambiguous (neither saved!), loose `03.ass` -> unmatched,
    //    while distinct `.sc.ass` + `.tc.ass` for E02 both land cleanly.
    const validAss = (line: string) =>
      `[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,${line}\n`;
    const zip = buildTestZip([
      { name: "SeasonA/[Group][Show][01][CHS].ass", data: Buffer.from(validAss("A")), compress: false },
      { name: "SeasonB/[Other][Show][01][CHS].ass", data: Buffer.from(validAss("B")), compress: false },
      { name: "03.ass", data: Buffer.from(validAss("Loose")), compress: false },
      { name: "[Group][Show][02].sc.ass", data: Buffer.from(validAss("E02 SC")), compress: false },
      { name: "[Group][Show][02].tc.ass", data: Buffer.from(validAss("E02 TC")), compress: false },
    ]);

    const res = await ingestAssrtSubtitlePackage({
      repository,
      accountId: "acct_default",
      tmdbId: 3030,
      mediaType: "anime",
      candidateId: 505,
      defaultSeasonNumber: 1,
      files: [{ filename: "pack.zip", url: "https://assrt.test/pack.zip" }],
      fetchBinary: async () => zip,
      rootDir: subsRoot,
    });

    expect(res.status).toBe("succeeded");
    expect(res.landedCount).toBe(1);
    expect(res.deduplicatedCount).toBe(0);
    expect(res.skippedCount).toBe(4);
    expect(res.episodes).toEqual(["S01E02"]);
    expect(res.ambiguous?.map((a) => a.fileName)).toEqual([
      "[Group][Show][01][CHS].ass",
      "[Other][Show][01][CHS].ass",
    ]);
    expect(res.ambiguous?.[0]?.candidates).toEqual(["S01E01"]);
    expect(res.unmatched).toEqual([
      expect.objectContaining({ fileName: "03.ass" }),
    ]);

    const stored = await repository.listLocalSubtitles({
      accountId: "acct_default",
      tmdbId: 3030,
      mediaType: "anime",
    });
    expect(stored.map((s) => s.episodeCode)).toEqual(["S01E02"]);
    expect(stored[0]?.fileName).toContain(".sc.ass");

    // 2. Direct package where ALL files are ambiguous or unmatched -> status="failed" with both arrays populated
    const allSkipped = await ingestAssrtSubtitlePackage({
      repository,
      accountId: "acct_default",
      tmdbId: 3031,
      mediaType: "anime",
      candidateId: 506,
      defaultSeasonNumber: 1,
      files: [
        { filename: "[A][Show][01][CHS].srt", url: "https://assrt.test/a.srt" },
        { filename: "[B][Show][01][CHS].srt", url: "https://assrt.test/b.srt" },
        { filename: "Show.Part2.srt", url: "https://assrt.test/p2.srt" },
      ],
      fetchBinary: async () => {
        throw new Error("should not download ambiguous/unmatched direct files");
      },
      rootDir: subsRoot,
    });
    expect(allSkipped.status).toBe("failed");
    expect(allSkipped.landedCount).toBe(0);
    expect(allSkipped.ambiguous).toHaveLength(2);
    expect(allSkipped.unmatched).toEqual([expect.objectContaining({ fileName: "Show.Part2.srt" })]);
    expect(
      await repository.listLocalSubtitles({ accountId: "acct_default", tmdbId: 3031, mediaType: "anime" }),
    ).toEqual([]);
  });
});

it("limits delegated ZIPs to one episode and keeps ordinary multi-episode uploads intact", async () => {
  const text = "1\n00:00:01,000 --> 00:00:02,000\n测试字幕\n";
  const data = buildTestZip(["S01E01", "S01E02"].map(code => ({ name: code + ".zh.srt", data: Buffer.from(text), compress: true })));
  const upload = { fileName: "show.zip", mediaType: "tv" as const, accountId: "test", tmdbId: 43,
    allowedSeasons: [1], defaultSeasonNumber: 1, rootDir: await makeTempDir(), data };
  const repository = new InMemoryWorkflowRepository();
  const first = await ingestUploadedSubtitlePayload({ ...upload, repository, matchEpisodeCodes: ["S01E01"] });
  expect(first).toMatchObject({ landedCount: 1, skippedCount: 1, episodes: ["S01E01"] });
  const second = await ingestUploadedSubtitlePayload({ ...upload, repository });
  expect(second).toMatchObject({ landedCount: 2, deduplicatedCount: 1, episodes: ["S01E01", "S01E02"] });
});

function buildPgsSegment(type: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt16BE(0x5047, 0);
  header.writeUInt32BE(0, 2);
  header.writeUInt32BE(0, 6);
  header.writeUInt8(type, 10);
  header.writeUInt16BE(payload.length, 11);
  return Buffer.concat([header, payload]);
}

function buildValidPgsDisplaySet(objectId = 0): Buffer {
  // PCS referencing objectId
  const pcs = Buffer.alloc(19);
  pcs.writeUInt16BE(1920, 0);
  pcs.writeUInt16BE(1080, 2);
  pcs.writeUInt8(0x10, 4); // frame rate
  pcs.writeUInt16BE(1, 5); // composition number
  pcs.writeUInt8(0x80, 7); // epoch start
  pcs.writeUInt8(0, 8); // palette update
  pcs.writeUInt8(0, 9); // palette id
  pcs.writeUInt8(1, 10); // 1 composition object
  pcs.writeUInt16BE(objectId, 11);
  pcs.writeUInt8(0, 13); // window id
  pcs.writeUInt8(0, 14); // not cropped
  pcs.writeUInt16BE(100, 15);
  pcs.writeUInt16BE(900, 17);

  // ODS defining objectId with complete header & RLE data
  const rleData = Buffer.from([0x01, 0x02, 0x00, 0x00]);
  const ods = Buffer.alloc(11 + rleData.length);
  ods.writeUInt16BE(objectId, 0);
  ods.writeUInt8(0, 2); // version
  ods.writeUInt8(0xc0, 3); // first + last in sequence
  ods.writeUIntBE(4 + rleData.length, 4, 3);
  ods.writeUInt16BE(100, 7);
  ods.writeUInt16BE(40, 9);
  rleData.copy(ods, 11);

  return Buffer.concat([
    buildPgsSegment(0x16, pcs),
    buildPgsSegment(0x15, ods),
    buildPgsSegment(0x80, Buffer.alloc(0)),
  ]);
}

it("validates a complete PGS display set and rejects 1-byte stub or unreferenced ODS segments", async () => {
  const rootDir = await makeTempDir();
  const repository = new InMemoryWorkflowRepository();
  const base = {
    repository,
    rootDir,
    accountId: "acct",
    tmdbId: 88,
    mediaType: "movie" as const,
    seasonNumber: 0,
    episodeCode: "MOVIE",
    fileName: "test.zh.sup",
    source: "upload" as const,
    requireTimedDialogue: true,
  };

  // 1-byte stub ODS rejected
  await expect(saveLocalSubtitleFile({ ...base, rawBytes: buildPgsSegment(0x15, Buffer.from([0x00])) }))
    .rejects.toThrow("LOCAL_SUBTITLE_INVALID_CONTENT");
  // Unreferenced complete ODS rejected
  const unrefOds = Buffer.alloc(15);
  unrefOds.writeUInt16BE(0, 0);
  unrefOds.writeUInt8(0xc0, 3);
  unrefOds.writeUIntBE(8, 4, 3);
  unrefOds.writeUInt16BE(10, 7);
  unrefOds.writeUInt16BE(10, 9);
  await expect(saveLocalSubtitleFile({ ...base, rawBytes: Buffer.concat([buildPgsSegment(0x15, unrefOds), buildPgsSegment(0x80, Buffer.alloc(0))]) }))
    .rejects.toThrow("LOCAL_SUBTITLE_INVALID_CONTENT");
  // Complete display set accepted
  const saved = await saveLocalSubtitleFile({ ...base, rawBytes: buildValidPgsDisplaySet(7) });
  expect(saved.subtitle.ext).toBe("sup");
});

it("aborts persistSubtitlePayloads and Assrt direct ingestion instead of skipping or reporting success", async () => {
  const rootDir = await makeTempDir();
  const repository = new InMemoryWorkflowRepository();
  const text = "1\n00:00:01,000 --> 00:00:02,000\n你好世界\n";
  const zip = buildTestZip([
    { name: "S01E01.zh.srt", data: Buffer.from(text), compress: true },
    { name: "S01E02.zh.srt", data: Buffer.from(text), compress: true },
  ]);

  const controller = new AbortController();
  let calls = 0;
  await expect(ingestUploadedSubtitlePayload({
    repository,
    rootDir,
    accountId: "acct",
    tmdbId: 90,
    mediaType: "tv",
    defaultSeasonNumber: 1,
    fileName: "subs.zip",
    data: zip,
    signal: controller.signal,
    saveFile: async (args) => {
      calls += 1;
      const saved = await saveLocalSubtitleFile(args);
      controller.abort(new DOMException("cancelled", "AbortError"));
      return saved;
    },
  })).rejects.toThrow();
  expect(calls).toBe(1);

  const assrtController = new AbortController();
  await expect(ingestAssrtSubtitlePackage({
    repository,
    rootDir,
    accountId: "acct",
    tmdbId: 91,
    mediaType: "tv",
    defaultSeasonNumber: 1,
    candidateId: 1,
    signal: assrtController.signal,
    files: [
      { filename: "S01E01.zh.srt", url: "https://assrt.test/1.srt", inlineText: text },
      { filename: "S01E02.zh.srt", url: "https://assrt.test/2.srt", inlineText: text },
    ],
    saveFile: async (args) => {
      assrtController.abort(new DOMException("cancelled", "AbortError"));
      throw new DOMException("cancelled", "AbortError");
    },
  })).rejects.toThrow();
});

it("does not rename live subtitle to .del when delete signal is already aborted", async () => {
  const { readFile } = await import("node:fs/promises");
  const rootDir = await makeTempDir();
  const repository = new InMemoryWorkflowRepository();
  const { subtitle } = await saveLocalSubtitleFile({
    repository,
    rootDir,
    accountId: "acct",
    tmdbId: 92,
    mediaType: "movie",
    seasonNumber: 0,
    episodeCode: "MOVIE",
    fileName: "movie.zh.srt",
    rawBytes: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n正文\n"),
    source: "upload",
  });
  const controller = new AbortController();
  controller.abort(new DOMException("cancelled", "AbortError"));
  await expect(deleteLocalSubtitleFileAndRecord({
    repository,
    rootDir,
    accountId: "acct",
    id: subtitle.id,
    signal: controller.signal,
  })).rejects.toThrow();
  const onDisk = await readFile(path.join(rootDir, subtitle.storageKey), "utf8");
  expect(onDisk).toContain("正文");
});

it("rejects non-timed SRT and stub PGS on upload and Assrt import even without matchEpisodeCodes (B4)", async () => {
  const rootDir = await makeTempDir();
  const repository = new InMemoryWorkflowRepository();
  const fakeSrt = Buffer.from("plain text without any timing cues\n", "utf8");
  const uploadRes = await ingestUploadedSubtitlePayload({
    repository,
    rootDir,
    accountId: "acct",
    tmdbId: 93,
    mediaType: "tv",
    defaultSeasonNumber: 1,
    targetSeasonNumber: 1,
    targetEpisodeCode: "S01E01",
    fileName: "Show.S01E01.en.srt",
    data: fakeSrt,
  });
  expect(uploadRes.status).toBe("failed");
  expect(uploadRes.landedCount).toBe(0);
  expect(await repository.listAllLocalSubtitles!("acct")).toHaveLength(0);

  const assrtRes = await ingestAssrtSubtitlePackage({
    repository,
    rootDir,
    accountId: "acct",
    tmdbId: 93,
    mediaType: "tv",
    candidateId: 55,
    defaultSeasonNumber: 1,
    targetSeasonNumber: 1,
    targetEpisodeCode: "S01E01",
    files: [{ filename: "Show.S01E01.en.srt", url: "https://assrt.test/fake.srt", inlineText: "not a subtitle" }],
  });
  expect(assrtRes.status).toBe("failed");
  expect(assrtRes.landedCount).toBe(0);
  expect(await repository.listAllLocalSubtitles!("acct")).toHaveLength(0);

  const validZip = buildTestZip([
    { name: "Show.S01E01.en.srt", data: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nHello\n"), compress: true },
    { name: "Show.S01E02.en.srt", data: fakeSrt, compress: true },
  ]);
  const zipRes = await ingestUploadedSubtitlePayload({
    repository,
    rootDir,
    accountId: "acct",
    tmdbId: 93,
    mediaType: "tv",
    defaultSeasonNumber: 1,
    fileName: "Show.S01.zip",
    data: validZip,
  });
  expect(zipRes.status).toBe("succeeded");
  expect(zipRes.landedCount).toBe(1);
  expect(zipRes.skippedCount).toBe(1);
});

it("P1 inspects eight ZIP translations without writes and pins one archive member by content", async () => {
  const repository = new InMemoryWorkflowRepository(), rootDir = await makeTempDir();
  const rows = ["chs","cht","chs&eng","cht&eng"].flatMap((lang, i) => ["BluRay","AMZN.WEB-DL"].map((source, j) => ({
    name: `Thunderbolts.2025.${source}.${lang}.srt`, compress: true,
    data: Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\n${lang.startsWith("chs") ? "他们要来了" : "他們要來了"}${i}${j}${i >= 2 ? "\nThey are coming." : ""}\n`),
  })));
  const scope = { accountId: "acct_default", tmdbId: 986056, mediaType: "movie" as const };
  const input = { ...scope, repository, rootDir, candidateId: 800462, files: [{ filename: "pack.zip", url: "https://assrt.test/archive" }],
    fetchBinary: async () => buildTestZip(rows), release: "AMZN.WEB-DL.2160p" };
  const listing = await ingestAssrtSubtitlePackage({ ...input, inspectOnly: true });
  expect(listing.versions).toHaveLength(8);
  expect(listing.versions[0]).toMatchObject({ language: "简英双语", fileName: "Thunderbolts.2025.AMZN.WEB-DL.chs&eng.srt" });
  expect(await repository.listLocalSubtitles(scope)).toHaveLength(0);
  const one = listing.versions.find(v => v.fileName.endsWith("BluRay.cht.srt"))!;
  const picked = await ingestAssrtSubtitlePackage({ ...input, version: one.id });
  expect(picked).toMatchObject({ landedCount: 1, savedSubtitles: [{ fileName: one.fileName, sourceRef: "assrt:800462" }] });
  expect(await repository.listLocalSubtitles(scope)).toHaveLength(1);
  const changed = await ingestAssrtSubtitlePackage({ ...input, version: one.id, fetchBinary: async () => buildTestZip(rows.map(row =>
    ({ ...row, data: Buffer.concat([row.data, Buffer.from("\n")]) }))) });
  expect(changed.status).toBe("failed");
  expect(await repository.listLocalSubtitles(scope)).toHaveLength(1);
});

it("P1 user-uploaded ZIPs keep one translation per requested episode and never discard other episodes", async () => {
  const repository = new InMemoryWorkflowRepository(), rootDir = await makeTempDir();
  const entries = ["S01E01","S01E02"].flatMap(code => ["chs","chs&eng"].map(lang => ({
    name: `${code}.${lang}.srt`, compress: true, data: Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\n他们来了。${lang.includes("&") ? "\nThey are here." : ""}\n`),
  })));
  const input = { repository, rootDir, mediaType:"tv" as const, tmdbId:45, accountId:"test", defaultSeasonNumber:1,
    fileName:"pack.zip",data:buildTestZip(entries) };
  const only = await ingestUploadedSubtitlePayload({...input,matchEpisodeCodes:["S01E02"]});
  expect(only.savedSubtitles.map(row=>row.fileName)).toEqual(["S01E02.chs&eng.srt"]);
  const all = await ingestUploadedSubtitlePayload(input);
  expect(all.savedSubtitles.map(row=>row.fileName)).toEqual(["S01E01.chs&eng.srt","S01E02.chs&eng.srt"]);
});

describe("Assrt HTTP 493 / 429 rate-limit protection (#399)", () => {
  let server: Server | undefined;

  afterEach(async () => {
    resetAssrtDownloadThrottleForTests();
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server!.close((err) => (err ? reject(err) : resolve())),
    );
    server = undefined;
  });

  const loopbackLookup = ((
    _hostname: string,
    options: unknown,
    callback?: unknown,
  ) => {
    const cb = (typeof options === "function" ? options : callback) as (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
    if (all) cb(null, [{ address: "127.0.0.1", family: 4 }]);
    else cb(null, "127.0.0.1", 4);
  }) as unknown as typeof import("node:dns").lookup;

  it("attaches Referer only on *.assrt.net, strips it on cross-origin redirect, and retries HTTP 493/429 with bounded backoff", async () => {
    expect(isAssrtHost("file0.assrt.net")).toBe(true);
    expect(isAssrtHost("assrt.net.")).toBe(true);
    expect(isAssrtHost("evil-assrt.net")).toBe(false);

    const seen: Array<{ host: string; url: string; referer: string | undefined }> = [];
    let port = 0;
    let attempts493 = 0;
    server = createServer((req, res) => {
      seen.push({
        host: req.headers.host ?? "",
        url: req.url ?? "",
        referer: req.headers.referer,
      });
      if (req.url === "/redirect-out") {
        res.writeHead(302, { Location: `http://cdn.subdl.example:${port}/final.srt` });
        res.end();
        return;
      }
      if (req.url === "/final.srt") {
        res.writeHead(200);
        res.end("1\n00:00:01,000 --> 00:00:02,000\nCross-origin OK\n");
        return;
      }
      if (req.url === "/flaky-493.srt") {
        attempts493 += 1;
        if (attempts493 < 3) {
          res.writeHead(493);
          res.end("Rate Limited");
          return;
        }
        res.writeHead(200);
        res.end("1\n00:00:01,000 --> 00:00:02,000\nRecovered after 493\n");
        return;
      }
      res.writeHead(493);
      res.end("Blocked");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;

    const redirected = await downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/redirect-out`, {
      maxBytes: 64 * 1024,
      minIntervalMs: 0,
      retryDelaysMs: [5, 10],
      lookupImpl: loopbackLookup,
    });
    expect(redirected.toString("utf8")).toContain("Cross-origin OK");
    expect(seen[0]).toMatchObject({ host: `file0.assrt.net:${port}`, referer: "https://assrt.net/" });
    expect(seen[1]).toMatchObject({ host: `cdn.subdl.example:${port}`, referer: undefined });

    const recovered = await downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/flaky-493.srt`, {
      maxBytes: 64 * 1024,
      minIntervalMs: 0,
      retryDelaysMs: [5, 10],
      lookupImpl: loopbackLookup,
    });
    expect(recovered.toString("utf8")).toContain("Recovered after 493");
    expect(attempts493).toBe(3);

    await expect(
      downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/always-493.srt`, {
        maxBytes: 64 * 1024,
        minIntervalMs: 0,
        retryDelaysMs: [5, 10],
        lookupImpl: loopbackLookup,
      }),
    ).rejects.toThrow("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 493");
  });

  it("serializes *.assrt.net requests with >=350ms default spacing without delaying non-assrt domains", async () => {
    let activeAssrt = 0;
    let maxConcurrentAssrt = 0;
    const assrtTimestamps: number[] = [];
    server = createServer((req, res) => {
      const host = req.headers.host ?? "";
      if (host.startsWith("file0.assrt.net")) {
        activeAssrt += 1;
        maxConcurrentAssrt = Math.max(maxConcurrentAssrt, activeAssrt);
        assrtTimestamps.push(Date.now());
        setTimeout(() => {
          activeAssrt -= 1;
          res.writeHead(200);
          res.end("ok");
        }, 25);
        return;
      }
      res.writeHead(200);
      res.end("fast");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    resetAssrtDownloadThrottleForTests();
    await Promise.all([
      downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/1.srt`, {
        maxBytes: 4096,
        lookupImpl: loopbackLookup,
      }),
      downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/2.srt`, {
        maxBytes: 4096,
        lookupImpl: loopbackLookup,
      }),
      downloadExternalSubtitleBytes(`http://cdn.subdl.example:${port}/other.srt`, {
        maxBytes: 4096,
        lookupImpl: loopbackLookup,
      }),
    ]);

    expect(maxConcurrentAssrt).toBe(1);
    expect(assrtTimestamps).toHaveLength(2);
    // Allow minor Windows timer jitter (350ms configured, >=330ms wall-clock)
    expect(assrtTimestamps[1]! - assrtTimestamps[0]!).toBeGreaterThanOrEqual(330);
  });

  it("uses concurrency 1 for assrt, short-circuits fallback queue & remaining episodes on HTTP 493 without refreshing detail, and flags inspectOnly rateLimit", async () => {
    const repository = new InMemoryWorkflowRepository();
    const rootDir = await makeTempDir();
    const refreshFiles = vi.fn(async () => []);
    const requestedUrls: string[] = [];

    const stormResult = await ingestAssrtSubtitlePackage({
      repository,
      rootDir,
      accountId: "acct",
      tmdbId: 500,
      mediaType: "tv",
      candidateId: 901,
      source: "assrt",
      defaultSeasonNumber: 1,
      refreshFiles,
      files: [
        { filename: "Show.S01E01.chs&eng.srt", url: "https://file0.assrt.net/e1-a.srt" },
        { filename: "Show.S01E01.chs.srt", url: "https://file0.assrt.net/e1-b.srt" },
        { filename: "Show.S01E01.cht.srt", url: "https://file0.assrt.net/e1-c.srt" },
        { filename: "Show.S01E02.chs&eng.srt", url: "https://file0.assrt.net/e2-a.srt" },
        { filename: "Show.S01E03.chs&eng.srt", url: "https://file0.assrt.net/e3-a.srt" },
      ],
      fetchBinary: async (url) => {
        requestedUrls.push(url);
        throw new Error("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 493");
      },
    });

    // Stopped immediately on the very first 493 — zero fallback hits on E01[b/c] and zero hits on E02/E03!
    expect(requestedUrls).toEqual(["https://file0.assrt.net/e1-a.srt"]);
    expect(refreshFiles).not.toHaveBeenCalled();
    expect(stormResult.status).toBe("failed");
    expect(stormResult.error).toBe(ASSRT_DOWNLOAD_RATE_LIMIT_MESSAGE);
    expect(isSubtitleRateLimitError(stormResult.error)).toBe(true);
    expect(describeSubtitleDownloadError("upstream returned HTTP 493", "assrt")).toBe(ASSRT_DOWNLOAD_RATE_LIMIT_MESSAGE);

    // ZIP inspectOnly and normal ZIP import surface rateLimited + Chinese 493 message
    const zipInspected = await ingestAssrtSubtitlePackage({
      repository,
      rootDir,
      accountId: "acct",
      tmdbId: 500,
      mediaType: "movie",
      candidateId: 902,
      source: "assrt",
      inspectOnly: true,
      files: [{ filename: "pack.zip", url: "https://file0.assrt.net/pack.zip" }],
      fetchBinary: async () => {
        throw new Error("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 493");
      },
    });
    expect(zipInspected).toEqual({
      status: "inspected",
      versions: [],
      rateLimited: true,
      error: ASSRT_DOWNLOAD_RATE_LIMIT_MESSAGE,
    });

    const zipImported = await ingestAssrtSubtitlePackage({
      repository,
      rootDir,
      accountId: "acct",
      tmdbId: 500,
      mediaType: "movie",
      candidateId: 902,
      source: "assrt",
      files: [{ filename: "pack.zip", url: "https://file0.assrt.net/pack.zip" }],
      fetchBinary: async () => {
        throw new Error("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 493");
      },
    });
    expect(zipImported.status).toBe("failed");
    expect(zipImported.error).toBe(ASSRT_DOWNLOAD_RATE_LIMIT_MESSAGE);
  });

  it("times out a queued Assrt caller promptly at its own deadlineMs without overlapping active downstream requests", async () => {
    let activeAssrt = 0;
    let maxConcurrentAssrt = 0;
    const servedPaths: string[] = [];
    server = createServer((req, res) => {
      activeAssrt += 1;
      maxConcurrentAssrt = Math.max(maxConcurrentAssrt, activeAssrt);
      servedPaths.push(req.url ?? "");
      const holdMs = req.url === "/slow-first.srt" ? 260 : 20;
      setTimeout(() => {
        activeAssrt -= 1;
        res.writeHead(200);
        res.end(`ok:${req.url}`);
      }, holdMs);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    resetAssrtDownloadThrottleForTests();
    const first = downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/slow-first.srt`, {
      maxBytes: 4096,
      minIntervalMs: 0,
      timeoutMs: 2_000,
      lookupImpl: loopbackLookup,
    });
    // Middle waiter has a short 70ms deadline while `/slow-first.srt` holds the slot for ~260ms
    const middleStartedAt = Date.now();
    const middle = downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/middle-timeout.srt`, {
      maxBytes: 4096,
      minIntervalMs: 0,
      timeoutMs: 70,
      lookupImpl: loopbackLookup,
    }).then(
      () => ({ ok: true as const, elapsedMs: Date.now() - middleStartedAt }),
      (err: unknown) => ({
        ok: false as const,
        message: err instanceof Error ? err.message : String(err),
        elapsedMs: Date.now() - middleStartedAt,
      }),
    );
    // Downstream third caller must still wait until `/slow-first.srt` finishes (never overlapping!)
    const third = downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/third-after.srt`, {
      maxBytes: 4096,
      minIntervalMs: 0,
      timeoutMs: 2_000,
      lookupImpl: loopbackLookup,
    });

    const [firstBuf, middleOutcome, thirdBuf] = await Promise.all([first, middle, third]);
    expect(firstBuf.toString("utf8")).toBe("ok:/slow-first.srt");
    expect(middleOutcome.ok).toBe(false);
    if (!middleOutcome.ok) {
      expect(middleOutcome.message).toBe("LOCAL_SUBTITLE_DOWNLOAD_FAILED: download timed out");
      // Timed out promptly around ~70ms instead of waiting ~260ms for `/slow-first.srt`!
      expect(middleOutcome.elapsedMs).toBeLessThan(210);
    }
    expect(thirdBuf.toString("utf8")).toBe("ok:/third-after.srt");
    expect(maxConcurrentAssrt).toBe(1);
    expect(servedPaths).toEqual(["/slow-first.srt", "/third-after.srt"]);
  });

  it("records shared Assrt cooldown on Retry-After: 60 and exhausted 493 so sibling callers fast-fail without hitting the host", async () => {
    let requestCount = 0;
    server = createServer((req, res) => {
      requestCount += 1;
      if (req.url === "/retry-after-60.srt") {
        res.writeHead(493, { "Retry-After": "60" });
        res.end("Rate Limited 60s");
        return;
      }
      res.writeHead(493);
      res.end("Rate Limited No Header");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    resetAssrtDownloadThrottleForTests();
    await expect(
      downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/retry-after-60.srt`, {
        maxBytes: 4096,
        minIntervalMs: 0,
        timeoutMs: 20_000,
        lookupImpl: loopbackLookup,
      }),
    ).rejects.toThrow("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 493");
    expect(requestCount).toBe(1);
    expect(getAssrtRateLimitCooldownUntilMsForTests()).toBeGreaterThan(Date.now() + 50_000);

    // Subsequent caller with default 20s deadline fast-fails immediately without contacting the host!
    const siblingStartedAt = Date.now();
    await expect(
      downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/sibling.srt`, {
        maxBytes: 4096,
        minIntervalMs: 0,
        timeoutMs: 20_000,
        lookupImpl: loopbackLookup,
      }),
    ).rejects.toThrow("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 493");
    expect(Date.now() - siblingStartedAt).toBeLessThan(100);
    expect(requestCount).toBe(1);

    // Also verify exhausted retries without Retry-After record a shared cooldown (>= last retry delay)
    resetAssrtDownloadThrottleForTests();
    requestCount = 0;
    await expect(
      downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/exhausted-no-header.srt`, {
        maxBytes: 4096,
        minIntervalMs: 0,
        retryDelaysMs: [],
        timeoutMs: 5_000,
        lookupImpl: loopbackLookup,
      }),
    ).rejects.toThrow("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 493");
    expect(requestCount).toBe(1);
    expect(getAssrtRateLimitCooldownUntilMsForTests()).toBeGreaterThan(Date.now() + 2_000);

    // Sibling with 500ms deadline (< ~2.8s remaining cooldown) also fast-fails without hitting the host!
    await expect(
      downloadExternalSubtitleBytes(`http://file0.assrt.net:${port}/sibling-short.srt`, {
        maxBytes: 4096,
        minIntervalMs: 0,
        timeoutMs: 500,
        lookupImpl: loopbackLookup,
      }),
    ).rejects.toThrow("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP 493");
    expect(requestCount).toBe(1);
  });
});
