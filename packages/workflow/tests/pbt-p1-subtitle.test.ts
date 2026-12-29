import { expect, it, vi } from "vitest";
import fc from "fast-check";
import { safeSubtitleLabel } from "../src/sync/subtitle.js";
import { subtitleCandidateScore, subtitleMatch, subtitleRelease } from "../src/sync/subtitle-display.js";
import { AssrtSubtitleProvider } from "../src/subtitle-provider.js";
import { SubdlSubtitleProvider } from "../src/subdl-provider.js";
import { CompositeSubtitleProvider } from "../src/multi-subtitle-provider.js";
import { ingestAssrtSubtitlePackage, prepareLocalSubtitleFile } from "../src/local-subtitles.js";

it("keeps real bilingual release names and refuses paths, addresses and credentials", () => {
  fc.assert(fc.property(fc.constantFrom("简&英", "繁+英", "chs&eng", "cht+eng"),
    fc.constantFrom("Thunderbolts.2025.2160p.UHD.Blu-ray.Remux.DV.HDR.HEVC", "Mutiny 2026 1080p AMZN WEB-DL H264-ppkhoa",
      "TheVeryLongEnglishMovieReleaseNameWithWordsAndNumbers2026", "【双语】（院线版）"),
    (lang, release) => {
      expect(safeSubtitleLabel(lang, 64)).toBe(true);
      expect(safeSubtitleLabel(release + "." + lang + ".ass", 160)).toBe(true);
    }));
  for (const secret of ["http://host/path", "file:private", "data:text", "10.0.0.1", "[2001:db8::1]", "host.local",
    "127.0.0.1:9090", "../movie", "folder\\movie", "..", "a%2Fb", "a?key=1", "a&token=b", "x".repeat(43),
    "0123456789abcdef".repeat(3), "uGbKHFWvTLoZE8jkwZQNp7dOel52rAYvVB4x-3YSfKc", "Bearer abcde"]) {
    expect(safeSubtitleLabel("Film." + secret + ".srt", 200), secret).toBe(false);
  }
});

it("drops provider placeholders and duplicate titles without throwing away actual release evidence", async () => {
  const provider = new AssrtSubtitleProvider({ token: "test", fetchJson: async () => ({ status: 0, sub: { subs: [
    { id: 1, native_name: "雷霆特攻队", videoname: "不知道", lang: { desc: "未知" } },
    { id: 2, native_name: "雷霆特攻队", videoname: "雷霆特攻队" },
    { id: 3, native_name: "Unknown", videoname: "Mutiny 2026 1080p AMZN WEB-DL H264-ppkhoa.mkv" },
  ] } }) });
  const rows = await provider.search("Thunderbolts");
  expect(rows.map(r => r.title)).toEqual(["雷霆特攻队", "雷霆特攻队", "Mutiny 2026 1080p AMZN WEB-DL H264-ppkhoa"]);
  expect(rows[0]?.lang).toBe("");
});

it("emits the fast source while a slower source is still blocked, without duplicate routes", async () => {
  let finish!: (value: unknown) => void;
  const slow = new Promise(resolve => { finish = resolve; });
  const provider = new CompositeSubtitleProvider({
    assrt: new AssrtSubtitleProvider({ token: "test", fetchJson: () => slow }),
    subdl: new SubdlSubtitleProvider({ apiKey: "test", tmdbId: 42, mediaType: "movie", fetchJson: async () =>
      ({ status: true, subtitles: [{ release_name: "Film.chs.srt", url: "/subtitle/123.zip", lang: "ZH" }] }) }),
  });
  const progress = vi.fn();
  const all = provider.search("Film", undefined, progress);
  try {
    await vi.waitFor(() => expect(progress).toHaveBeenCalledWith([expect.objectContaining({ source: "subdl" })], 1), { timeout: 250 });
  } finally { finish({ status: 0, sub: { subs: [{ id: 1, native_name: "Film" }, { id: 1, native_name: "Film" }] } }); }
  expect((await all).map(item => item.source)).toEqual(["subdl", "assrt"]);
});

const srt = (line: string) => "1\n00:00:01,000 --> 00:00:02,000\n" + line + "\n";
it("inspects versions read-only and saves exactly the pinned file or the best match", async () => {
  const saveFile = vi.fn(async (input: Parameters<typeof prepareLocalSubtitleFile>[0]) =>
    ({ subtitle: prepareLocalSubtitleFile(input).record, deduplicated: false }));
  const input = { repository: {}, accountId: "test", tmdbId: 986056, mediaType: "movie" as const, candidateId: 800462,
    saveFile, files: ["chs", "cht", "chs&eng", "cht&eng"].flatMap(tag => ["BluRay", "AMZN.WEB-DL"].map(release => ({
      filename: "Thunderbolts.2025." + release + "." + tag + ".srt", url: "",
      inlineText: srt((tag.startsWith("chs") ? "这是简体。" : "這是繁體。") + (tag.endsWith("eng") ? "\nThis is a test." : "")),
    }))), release: "2160p AMZN WEB-DL", preferredLanguage: "bilingual" };
  const inspected = await ingestAssrtSubtitlePackage({ ...input, inspectOnly: true });
  expect(saveFile).not.toHaveBeenCalled();
  expect(inspected.versions).toHaveLength(8);
  expect(inspected.versions?.[0]?.fileName).toContain("AMZN.WEB-DL.chs&eng");
  const best = await ingestAssrtSubtitlePackage(input);
  expect(best.savedSubtitles.map(s => s.fileName)).toEqual(["Thunderbolts.2025.AMZN.WEB-DL.chs&eng.srt"]);
  const explicit = inspected.versions!.find(v => v.fileName.includes("BluRay.cht.srt"))!;
  const picked = await ingestAssrtSubtitlePackage({ ...input, files: input.files.slice().reverse(), version: explicit.id });
  expect(picked.savedSubtitles.map(s => s.fileName)).toEqual([explicit.fileName]);
  const missing = await ingestAssrtSubtitlePackage({ ...input, version: "0".repeat(64) });
  expect(missing.status).toBe("failed");
  expect(saveFile).toHaveBeenCalledTimes(2);
});

it("recognizes separate ASS dialogue lines at the same time and leaves unrelated English credits alone", () => {
  const ass = (start:string,end:string) => Buffer.from("[Script Info]\nScriptType: v4.00+\n[Events]\n" +
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
    "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,他們還在這裡嗎\n" +
    `Dialogue: 0,${start},${end},Default,,0,0,0,,Are they still here?\n`);
  const row = (start:string,end:string) => prepareLocalSubtitleFile({ repository:{}, accountId:"test", tmdbId:42,
    mediaType:"movie", seasonNumber:0,episodeCode:"MOVIE",fileName:"subtitle.MOVIE.ass",source:"assrt",requireTimedDialogue:true,
    rawBytes:ass(start,end) }).record;
  expect(row("0:00:01.00","0:00:02.00").title).toBe("繁英双语");
  expect(row("0:00:03.00","0:00:04.00").title).toBe("繁体中文");
});

it("does not penalize 4K video against 1080p WEB-DL, preserves formatted group, and avoids cross-file bilingual", () => {
  const match = subtitleMatch("Thunderbolts.2025.1080p.AMZN.WEB-DL.H264-KyoGo.ass", "2160p AMZN WEB-DL · KyoGo");
  expect(match.matched).toBe(true);
  expect(match.score).toBeGreaterThan(0);
  expect(subtitleRelease("AMZN WEB-DL · 2160p · KyoGo").group).toBe("KyoGo");
  const singleZh = subtitleCandidateScore({ title: "Film", lang: "简体中文" }, {});
  const packMono = subtitleCandidateScore({ title: "Film", lang: "简体中文 · English" }, {});
  const trueDual = subtitleCandidateScore({ title: "Film", lang: "简英双语" }, {});
  expect(packMono).toBe(singleZh);
  expect(trueDual).toBeGreaterThan(packMono);
});

it("preserves normal colons in titles and scopes episode version counts in AssrtSubtitleProvider", async () => {
  const provider = new AssrtSubtitleProvider({
    token: "secretToken123",
    seasonNumber: 1,
    episodeNumber: 3,
    fetchJson: async () => ({
      status: 0,
      sub: {
        subs: [
          {
            id: 101,
            native_name: "Mission: Impossible",
            videoname: "碟中谍：致命清算",
            filelist: [
              { f: "Show.S01E01.chs.srt" },
              { f: "Show.S01E02.chs.srt" },
              { f: "Show.S01E03.chs.srt" },
            ],
          },
          {
            id: 102,
            native_name: "Bad https://evil.example/a",
            videoname: "Valid.Show.S01E03.ass",
            filelist: [
              { f: "Show.S01E03.chs.ass" },
              { f: "Show.S01E03.cht.srt" },
            ],
          },
        ],
      },
    }),
  });
  const rows = await provider.search("Mission");
  expect(rows[0]?.title).toContain("Mission · Impossible");
  expect(rows[0]?.versions).toBeUndefined();
  expect(rows[1]?.versions).toBe(2);
});

it("distinguishes duplicate direct-link filenames, falls back on download failure, and counts skipped candidates", async () => {
  const saveFile = vi.fn(async (input: Parameters<typeof prepareLocalSubtitleFile>[0]) =>
    ({ subtitle: prepareLocalSubtitleFile(input).record, deduplicated: false }));
  const files = [
    { filename: "Thunderbolts.2025.chs&eng.srt", url: "https://example.com/a/1.srt" },
    { filename: "Thunderbolts.2025.chs&eng.srt", url: "https://example.com/b/2.srt" },
    { filename: "Thunderbolts.2025.chs.srt", url: "https://example.com/c/3.srt" },
  ];
  const inspected = await ingestAssrtSubtitlePackage({
    repository: {}, accountId: "test", tmdbId: 986056, mediaType: "movie", candidateId: 9001,
    files, inspectOnly: true, saveFile,
  });
  expect(inspected.versions).toHaveLength(3);
  expect(new Set(inspected.versions!.map(v => v.id)).size).toBe(3);
  const fetchBinary = vi.fn(async (url: string) => {
    if (url.includes("/a/1.srt")) throw new Error("HTTP 502");
    return Buffer.from(srt("这是简体中文\nHello there"), "utf8");
  });
  const res = await ingestAssrtSubtitlePackage({
    repository: {}, accountId: "test", tmdbId: 986056, mediaType: "movie", candidateId: 9001,
    files, singleSelection: true, saveFile, fetchBinary,
  });
  expect(res.status).toBe("succeeded");
  expect(res.landedCount).toBe(1);
  expect(res.skippedCount).toBeGreaterThanOrEqual(2);
  expect(fetchBinary).toHaveBeenCalledTimes(2);
});

it("preserves non-English bilingual labels in prepareLocalSubtitleFile", () => {
  const ja = prepareLocalSubtitleFile({
    repository: {}, accountId: "test", tmdbId: 99, mediaType: "movie", seasonNumber: 0, episodeCode: "MOVIE",
    fileName: "Movie.ja.ass", source: "assrt", requireTimedDialogue: true,
    rawBytes: Buffer.from("[Script Info]\nScriptType: v4.00+\n[Events]\n" +
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
      "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,这是简体中文\n" +
      "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Konnichiwa sekai\n"),
  }).record;
  expect(ja.title).toBe("简日双语");
});
