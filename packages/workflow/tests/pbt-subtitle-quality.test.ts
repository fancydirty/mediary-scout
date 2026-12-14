import fc from "fast-check";
import { it, expect } from "vitest";
import { inspectSubtitleText } from "../src/subtitle-quality.js";

it("uses visible dialogue and valid timing, leaving ambiguous script and Latin language unidentified", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 59 }), fc.constantFrom("srt", "vtt"), (seconds, ext) => {
      const track = (body: string) =>
        inspectSubtitleText(`1\n00:00:00,000 --> 00:00:${String(seconds).padStart(2, "0")},000\n${body}\n`, ext);
      expect(track("<i>谢谢你们</i>")).toMatchObject({ usable: true, chinese: true, variant: "hans", endSeconds: seconds });
      expect(track("謝謝你們")).toMatchObject({ usable: true, chinese: true, variant: "hant" });
      expect(track("我在哪里?")).toMatchObject({ usable: true, chinese: true, variant: "zh" });
      expect(track("我在哪里?\nWhere am I?")).toMatchObject({ variant: "bilingual" });
      for (const foreign of ["東京に戻って", "お気に入り", "Je parle français", "이번 주말", "Ich danke dir"]) {
        expect(track(foreign)).toMatchObject({ usable: true, chinese: false, variant: "unknown" });
      }
      for (const bad of ["", "\u0000", "\ufffd", "и\ue6c8\ue177ń?\ue177\ue6c8"]) expect(track(bad).usable).toBe(false);
    }),
  );
  expect(inspectSubtitleText("WEBVTT\n\n00:00:10.000 --> 00:00:01.000\n无效", "vtt").usable).toBe(false);
  expect(inspectSubtitleText("[Script Info]\nTitle: 简体中文\n[Events]\n", "ass").usable).toBe(false);
  expect(
    inspectSubtitleText(
      "[Script Info]\nTitle: English\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:04.00,0:00:06.00,Default,,0,0,0,,謝謝你們",
      "ass",
    ),
  ).toMatchObject({ usable: true, variant: "hant", cueCount: 1, endSeconds: 6 });
});

it("does not let a broken on-disk duplicate prevent a real repair or a bad timed package consume the backup slot", async () => {
  const { mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { InMemoryWorkflowRepository, saveLocalSubtitleFile, resolveLocalSubtitleFilePath } =
    await import("../src/index.js");
  const rootDir = await mkdtemp(join(tmpdir(), "subtitle-repair-"));
  try {
    const repository = new InMemoryWorkflowRepository();
    const scope = { accountId: "test", tmdbId: 77, mediaType: "movie" as const, seasonNumber: 0, episodeCode: "MOVIE" };
    const rawBytes = Buffer.from("1\n00:00:01,000 --> 00:00:03,000\n這裡是我們的家。\n");
    const file = {
      ...scope,
      rootDir,
      repository,
      rawBytes,
      fileName: "cinema.srt",
      source: "assrt" as const,
      requireTimedDialogue: true,
    };
    const first = await saveLocalSubtitleFile(file);
    expect(first.subtitle.language).toBe("zh-Hant");
    const path = resolveLocalSubtitleFilePath(rootDir, first.subtitle.storageKey);
    await writeFile(path, Buffer.alloc(rawBytes.length, 42));
    const replay = await saveLocalSubtitleFile(file);
    expect(replay.deduplicated).toBe(true);
    expect(await readFile(path)).toEqual(rawBytes);
    for (const broken of ["1\n00:00:05,000 --> 00:00:03,000\n沒有時間軸", "1\n00:00:01,000 --> 00:00:02,000\n\ufffd"]) {
      await expect(saveLocalSubtitleFile({ ...file, rawBytes: Buffer.from(broken) })).rejects.toThrow(/INVALID_CONTENT/);
    }
    expect(await repository.listLocalSubtitles(scope)).toHaveLength(1);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
