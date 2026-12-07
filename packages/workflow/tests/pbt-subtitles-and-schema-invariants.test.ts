import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { ConnectorMediaHitSchema, ConnectorSubtitleFileSchema } from "../src/connector-protocol.js";
import { ingestAssrtSubtitlePackage, resolveLocalSubtitleFilePath, resolveSubtitleTargetForFile, sanitizeSubtitleFileName } from "../src/local-subtitles.js";
import { PostgresWorkflowRepository } from "../src/postgres.js";
import { InMemoryWorkflowRepository } from "../src/repository.js";

const pbt = { seed: 0x2503, numRuns: 120 };
const word = fc.stringMatching(/^[A-Za-z]{1,12}$/);
const season = fc.integer({ min: 1, max: 99 });
const episode = fc.integer({ min: 1, max: 99 });
const two = (number: number) => String(number).padStart(2, "0");
const code = (seasonNumber: number, episodeNumber: number) => `S${two(seasonNumber)}E${two(episodeNumber)}`;
const files = {
  srt: (cue: string) => `1\n00:00:01,000 --> 00:00:02,000\n${cue}\n`,
  vtt: (cue: string) => `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${cue}\n`,
  ass: (cue: string) => `[Script Info]\nTitle: Test\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,${cue}\n`,
};

it("keeps explicit episode bindings season-strict, and movie bindings independent of episode-like names", () => {
  fc.assert(fc.property(word, season, episode, fc.constantFrom("srt", "vtt", "ass"), fc.constantFrom("tv", "anime"),
    (title, s, e, ext, mediaType) => {
      const otherSeason = s % 99 + 1;
      const otherEpisode = e % 99 + 1;
      const fileName = `${title}.${code(s, e)}.${ext}`;
      const allowedSeasons = [otherSeason, s];
      expect(resolveSubtitleTargetForFile({ fileName, mediaType, allowedSeasons, defaultSeasonNumber: otherSeason }))
        .toEqual({ seasonNumber: s, episodeCode: code(s, e), confidence: "explicit" });
      expect(resolveSubtitleTargetForFile({ fileName, mediaType, allowedSeasons: [otherSeason], defaultSeasonNumber: otherSeason })).toBeNull();
      expect(resolveSubtitleTargetForFile({ fileName, mediaType, targetEpisodeCode: code(s, e) }))
        .toEqual({ seasonNumber: s, episodeCode: code(s, e), confidence: "user" });
      for (const targetEpisodeCode of [code(otherSeason, e), code(s, otherEpisode)]) {
        expect(resolveSubtitleTargetForFile({ fileName, mediaType, targetEpisodeCode })).toBeNull();
      }
      const bracketed = `${title}.[${two(e)}].${ext}`;
      expect(resolveSubtitleTargetForFile({ fileName: bracketed, mediaType, allowedSeasons: [s] }))
        .toEqual({ seasonNumber: s, episodeCode: code(s, e), confidence: "pattern" });
      for (const ambiguousName of [bracketed, `${title}.E${two(e)}.${ext}`, `${two(e)}.${ext}`]) {
        expect(resolveSubtitleTargetForFile({ fileName: ambiguousName, mediaType, allowedSeasons })).toBeNull();
      }
      for (const movieName of [fileName, `${title}.2025.${ext}`]) {
        expect(resolveSubtitleTargetForFile({ fileName: movieName, mediaType: "movie" }))
          .toEqual({ seasonNumber: 0, episodeCode: "MOVIE", confidence: "explicit" });
      }
    }), pbt);
});

it("strips traversal from local labels but rejects it in storage keys and connector filenames", () => {
  fc.assert(fc.property(word, fc.constantFrom("../", "nested/../../", "..\\", "/", "C:\\"), (title, prefix) => {
    const name = `${title}.srt`;
    const untrusted = `${prefix}${name}`;
    expect(sanitizeSubtitleFileName(untrusted)).toBe(name);
    expect(sanitizeSubtitleFileName(`${prefix}\0${name}`)).toBe(name);
    expect(() => resolveLocalSubtitleFilePath("subtitles", untrusted)).toThrow(/LOCAL_SUBTITLE_INVALID_KEY/);
    expect(() => resolveLocalSubtitleFilePath("subtitles", `scope/../${name}`)).toThrow(/LOCAL_SUBTITLE_INVALID_KEY/);
    expect(() => resolveLocalSubtitleFilePath("subtitles", `scope/\0${name}`)).toThrow(/LOCAL_SUBTITLE_INVALID_KEY/);
    expect(resolveLocalSubtitleFilePath("subtitles", `scope/${name}`)).toBe(path.resolve("subtitles", "scope", name));
    expect(ConnectorSubtitleFileSchema.safeParse({ filename: untrusted, text: files.srt(title) }).success).toBe(false);
  }), pbt);
});

it("lands only inline UTF-8 for connectors and leaves ambiguous episode packs unbound", async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), "mediary-pbt-connectors-"));
  try {
    await fc.assert(fc.asyncProperty(word, season, episode, fc.boolean(), fc.boolean(), async (title, s, e, movie, reverse) => {
      const repository = new InMemoryWorkflowRepository();
      const fetchBinary = vi.fn(async () => { throw new Error("unexpected binary fetch"); });
      const refreshFiles = vi.fn(async () => { throw new Error("unexpected URL refresh"); });
      const otherSeason = s % 99 + 1;
      const filename = movie ? `${title}.2025.srt` : `${title}.${code(s, e)}.srt`;
      const otherFilename = `${title}.${code(otherSeason, e)}.srt`;
      const bareNumber = `${two(e)}.srt`;
      const eOnly = `${title}.E${two(e)}.srt`;
      const inlineText = files.srt(`字幕 ${title} 🎬`);
      const url = "https://subtitle.test/untrusted";
      const inline = [
        { filename, url, inlineText },
        ...(movie ? [] : [
          { filename: otherFilename, url, inlineText },
          { filename: bareNumber, url, inlineText },
          { filename: eOnly, url, inlineText },
        ]),
      ];
      // Run URL-only input as its own package too: otherwise a buggy archive
      // fallback might not be reached after a successful direct-file landing.
      const remoteOnly = [{ filename: "Only-remote.srt", url }, { filename: "archive.zip", url }];
      const input = { repository, accountId: "account", tmdbId: 42, candidateId: 7, source: "connector" as const,
        rootDir, fetchBinary, refreshFiles };
      const result = await ingestAssrtSubtitlePackage({ ...input, mediaType: movie ? "movie" : "tv", allowedSeasons: [s, otherSeason],
        defaultSeasonNumber: s, files: reverse ? [...remoteOnly, ...inline.reverse()] : [...inline, ...remoteOnly] });
      expect(result.status).toBe("succeeded");
      expect(result.landedCount).toBe(movie ? 1 : 2);
      expect(result.savedSubtitles.map(({ fileName, seasonNumber, episodeCode }) => [fileName, seasonNumber, episodeCode]).sort())
        .toEqual((movie ? [[filename, 0, "MOVIE"]] : [[filename, s, code(s, e)], [otherFilename, otherSeason, code(otherSeason, e)]]).sort());
      if (!movie) {
        expect(result.unmatched?.map((item) => item.fileName).sort()).toEqual([bareNumber, eOnly].sort());
      }
      for (const subtitle of result.savedSubtitles) {
        expect(await readFile(resolveLocalSubtitleFilePath(rootDir, subtitle.storageKey))).toEqual(Buffer.from(inlineText, "utf8"));
      }
      await expect(ingestAssrtSubtitlePackage({ ...input, mediaType: "movie", files: remoteOnly }))
        .resolves.toMatchObject({ status: "failed", landedCount: 0 });
      expect(fetchBinary).not.toHaveBeenCalled();
      expect(refreshFiles).not.toHaveBeenCalled();
    }), pbt);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

it("rejects NUL and lone surrogates in connector media hits, filenames and subtitle text", () => {
  fc.assert(fc.property(word, fc.nat(), fc.integer({ min: 0xd800, max: 0xdfff }), (word, index, surrogate) => {
    const at = index % (word.length + 1);
    const insert = (character: string) => `${word.slice(0, at)}${character}${word.slice(at)}`;
    const share = { kind: "share", brand: "quark", title: `${word} 🎬`, url: "https://pan.quark.cn/s/id", password: "1234", postedAt: "2026-01-01" };
    const magnet = { kind: "magnet", title: `${word} 🎬`, infoHash: "a".repeat(40) };
    expect(ConnectorMediaHitSchema.safeParse(share).success).toBe(true);
    expect(ConnectorMediaHitSchema.safeParse(magnet).success).toBe(true);
    expect(ConnectorSubtitleFileSchema.safeParse({ filename: `${insert("🎬")}.srt`, text: files.srt(insert("🎬")) }).success).toBe(true);
    for (const bad of [insert("\0"), insert(String.fromCharCode(surrogate))]) {
      for (const field of ["title", "url", "password", "postedAt"]) {
        expect(ConnectorMediaHitSchema.safeParse({ ...share, [field]: bad }).success).toBe(false);
      }
      for (const field of ["title", "infoHash"]) {
        expect(ConnectorMediaHitSchema.safeParse({ ...magnet, [field]: bad }).success).toBe(false);
      }
      expect(ConnectorSubtitleFileSchema.safeParse({ filename: `${bad}.srt`, text: files.srt(word) }).success).toBe(false);
      expect(ConnectorSubtitleFileSchema.safeParse({ filename: `${word}.srt`, text: files.srt(bad) }).success).toBe(false);
    }
  }), pbt);
});

it("accepts connector subtitle content only with the corresponding format extension", () => {
  fc.assert(fc.property(word, fc.boolean(), fc.boolean(), (cue, crlf, bom) => {
    const formats = ["srt", "vtt", "ass"] as const;
    for (const format of formats) {
      const text = `${bom ? "\uFEFF" : ""}${files[format](`字幕 ${cue} 🎬`).replaceAll("\n", crlf ? "\r\n" : "\n")}`;
      for (const extension of formats) {
        expect(ConnectorSubtitleFileSchema.safeParse({ filename: `${cue}.${extension}`, text }).success,
          `${format} content with .${extension} extension`).toBe(format === extension);
      }
    }
  }), pbt);
});

const transient = fc.constantFrom("ECONNREFUSED", "57P03");
const permanent = fc.constantFrom("28P01", "28000", "3D000");
const schemaWaves = fc.array(fc.record({ code: transient, callers: fc.integer({ min: 1, max: 5 }) }), { minLength: 1, maxLength: 5 });

it.each(["recovers", "latches"] as const)("shares one schema attempt per wave and %s appropriately", async (mode) => {
  await fc.assert(fc.asyncProperty(schemaWaves, permanent, fc.integer({ min: 2, max: 6 }),
    fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 4 }),
    async (initialWaves, permanentCode, finalCallers, followUps) => {
      // Deferred Pool.connect makes the first caller stay in flight while the
      // other callers in its wave enter. No wall clock or actual pg.Pool involved.
      let gate: Promise<void>;
      let releaseWave!: () => void;
      let failure: Error | undefined;
      const client = { query: vi.fn(async () => ({ rows: [] })), release: vi.fn() };
      const connect = vi.fn(async () => {
        await gate;
        if (failure) throw failure;
        return client;
      });
      const query = vi.fn(async () => ({ rows: [] }));
      const repository = new PostgresWorkflowRepository({ connect, query } as unknown as Pool);
      const terminalError = mode === "latches" ? Object.assign(new Error(permanentCode), { code: permanentCode }) : undefined;
      const waves = [
        ...initialWaves.map(({ code, callers }) => ({ callers, dbError: Object.assign(new Error(code), { code }), expectAttempt: true })),
        { callers: finalCallers, dbError: terminalError, expectAttempt: true },
        // Backend would now succeed, but permanent errors must stay latched.
        ...followUps.map((callers) => ({ callers, dbError: undefined, expectAttempt: false })),
      ];
      let expectedConnects = 0;
      let expectedReads = 0;
      for (const { callers, dbError, expectAttempt } of waves) {
        gate = new Promise<void>((resolve) => { releaseWave = resolve; });
        failure = dbError;
        const first = repository.getSetting("first");
        await Promise.resolve(); // Later arrivals still see the same in-flight attempt.
        const results = Promise.allSettled([first, ...Array.from({ length: callers - 1 }, () => repository.getSetting("follower"))]);
        releaseWave();
        const settled = await results;
        const expectedFailure = expectAttempt ? dbError : terminalError;
        expectedConnects += Number(expectAttempt);
        expectedReads += expectedFailure ? 0 : callers;
        expect(connect).toHaveBeenCalledTimes(expectedConnects);
        expect(query).toHaveBeenCalledTimes(expectedReads);
        expect(settled).toHaveLength(callers);
        for (const result of settled) {
          if (expectedFailure) {
            expect(result.status).toBe("rejected");
            if (result.status === "rejected") expect(result.reason).toBe(expectedFailure);
          } else {
            expect(result).toEqual({ status: "fulfilled", value: null });
          }
        }
      }
      expect(client.release).toHaveBeenCalledTimes(mode === "recovers" ? 1 : 0);
    }), pbt);
});

it("accepts CR, LF, and CRLF WebVTT for .vtt and rejects all three when disguised as .srt", () => {
  for (const eol of ["\n", "\r\n", "\r"]) {
    const vttText = `WEBVTT${eol}${eol}00:00:01.000 --> 00:00:02.000${eol}Hello${eol}`;
    expect(ConnectorSubtitleFileSchema.safeParse({ filename: "Movie.vtt", text: vttText }).success).toBe(true);
    expect(ConnectorSubtitleFileSchema.safeParse({ filename: "Movie.srt", text: vttText }).success).toBe(false);
  }
});
