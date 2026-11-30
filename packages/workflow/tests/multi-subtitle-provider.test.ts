import { describe, expect, it } from "vitest";
import { AssrtSubtitleProvider } from "../src/subtitle-provider.js";
import { SubdlSubtitleProvider, sanitizeSubdlExternalPath } from "../src/subdl-provider.js";
import {
  XUNLEI_SYNTHETIC_MIN_ID,
  XunleiSubtitleProvider,
  sanitizeXunleiSubtitleUrl,
} from "../src/xunlei-subtitle-provider.js";
import { CompositeSubtitleProvider, hasAnySubtitleSource } from "../src/multi-subtitle-provider.js";

describe("XunleiSubtitleProvider", () => {
  it("parses direct Chinese .srt/.ass results, ranks bilingual/clean above HDTS, and rejects untrusted hosts", async () => {
    const requestedUrls: string[] = [];
    const provider = new XunleiSubtitleProvider({
      mediaType: "tv",
      seasonNumber: 2,
      episodeNumber: 3,
      fetchJson: async (url) => {
        requestedUrls.push(url);
        return {
          code: 0,
          data: [
            {
              cid: "AAA",
              url: "https://subtitle.v.geilijiasu.com/AA/BB/AAA.srt",
              ext: "srt",
              name: "Stranger.Things.S02E03.HDTS.srt",
              simple_name: "简体[SRT]怪奇物语S02E03",
              languages: ["简体"],
            },
            {
              cid: "BBB",
              url: "https://subtitle.v.geilijiasu.com/CC/DD/BBB.ass",
              ext: "ass",
              name: "怪奇物语.S02E03.1080p.WEB-DL.简英双语.ass",
              simple_name: "双语[ASS]怪奇物语S02E03",
              languages: ["简体", "双语"],
            },
            {
              cid: "EVIL",
              url: "https://evil.example/malicious.srt",
              ext: "srt",
              name: "evil.srt",
            },
          ],
        };
      },
    });

    const candidates = await provider.search("怪奇物语");
    expect(requestedUrls[0]).toContain(encodeURIComponent("怪奇物语 S02E03"));
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.source).toBe("xunlei");
    expect(candidates[0]!.lang).toBe("简英双语");
    expect(candidates[0]!.id).toBeGreaterThanOrEqual(XUNLEI_SYNTHETIC_MIN_ID);
    expect(candidates[0]!.externalId).toBe("https://subtitle.v.geilijiasu.com/CC/DD/BBB.ass");

    const files = await provider.detail(candidates[0]!.id);
    expect(files).toEqual([
      {
        filename: "怪奇物语.S02E03.1080p.WEB-DL.简英双语.ass",
        url: "https://subtitle.v.geilijiasu.com/CC/DD/BBB.ass",
      },
    ]);

    expect(sanitizeXunleiSubtitleUrl("https://subtitle.v.geilijiasu.com/01/02/test.srt")).toBe(
      "https://subtitle.v.geilijiasu.com/01/02/test.srt",
    );
    expect(sanitizeXunleiSubtitleUrl("http://subtitle.v.geilijiasu.com/01/02/test.srt")).toBeNull();
    expect(sanitizeXunleiSubtitleUrl("https://evil.example/01/02/test.srt")).toBeNull();
    expect(sanitizeXunleiSubtitleUrl("https://subtitle.v.geilijiasu.com/../secret.srt")).toBeNull();
    expect(sanitizeXunleiSubtitleUrl("https://subtitle.v.geilijiasu.com:8443/01/02/test.srt")).toBeNull();
    expect(sanitizeXunleiSubtitleUrl("https://subtitle.v.geilijiasu.com/01/02/malware.exe")).toBeNull();

    // Long (>180 char) filename hint MUST still preserve its `.ass`/`.srt` extension!
    const longHint = `${"超长电影标题与字幕组描述信息".repeat(18)}.ass`;
    const detailed = await provider.detailByExternalId(
      "https://subtitle.v.geilijiasu.com/11/22/long.ass",
      longHint,
    );
    expect(detailed[0]?.filename.endsWith(".ass")).toBe(true);
    expect(detailed[0]!.filename.length).toBeLessThanOrEqual(180);
  });
});

describe("SubdlSubtitleProvider", () => {
  it("queries both ZH and ZH_BG, forwards season/episode numbers, and rejects unsafe paths", async () => {
    const requestedUrls: string[] = [];
    const provider = new SubdlSubtitleProvider({
      apiKey: "subdl-test-key",
      tmdbId: 66732,
      mediaType: "tv",
      seasonNumber: 4,
      episodeNumber: 1,
      fetchJson: async (url) => {
        requestedUrls.push(url);
        return {
          status: true,
          subtitles: [
            {
              release_name: "Stranger.Things.S04E01.2160p.WEB-DL.CHS.ENG",
              lang: "ZH_BG",
              author: "SubTeam",
              url: "/subtitle/12345-67890.zip",
            },
            {
              release_name: "Malicious.Path.Attack",
              lang: "ZH",
              url: "//evil.example/payload.zip",
            },
          ],
        };
      },
    });

    const candidates = await provider.search("怪奇物语");
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain("tmdb_id=66732");
    expect(requestedUrls[0]).toContain("languages=ZH%2CZH_BG");
    expect(requestedUrls[0]).toContain("season_number=4");
    expect(requestedUrls[0]).toContain("episode_number=1");
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.source).toBe("subdl");
    expect(candidates[0]!.externalId).toBe("/subtitle/12345-67890.zip");

    const files = await provider.detail(candidates[0]!.id);
    expect(files).toEqual([
      { filename: "12345-67890.zip", url: "https://dl.subdl.com/subtitle/12345-67890.zip" },
    ]);

    expect(sanitizeSubdlExternalPath("/subtitle/ok.zip")).toBe("/subtitle/ok.zip");
    expect(sanitizeSubdlExternalPath("https://evil.com/x.zip")).toBeNull();
    expect(sanitizeSubdlExternalPath("/subtitle/../etc/passwd")).toBeNull();
    expect(sanitizeSubdlExternalPath("/subtitle/%2e%2e/evil")).toBeNull();
    expect(sanitizeSubdlExternalPath("/admin/secret")).toBeNull();
    expect(sanitizeSubdlExternalPath("https://evil.example/subtitle/1.zip")).toBeNull();
    expect(sanitizeSubdlExternalPath("https://dl.subdl.com/subtitle/12345.zip")).toBe("/subtitle/12345.zip");
  });
});

describe("CompositeSubtitleProvider", () => {
  it("merges assrt + xunlei + subdl, isolates errors, and routes synthetic IDs without leaking", async () => {
    expect(hasAnySubtitleSource({})).toBe(false);
    expect(hasAnySubtitleSource({ xunleiEnabled: false })).toBe(false);
    expect(hasAnySubtitleSource({ xunleiEnabled: true })).toBe(true);
    expect(hasAnySubtitleSource({ assrtToken: "t" })).toBe(true);
    expect(hasAnySubtitleSource({ subdlApiKey: "k" })).toBe(true);

    const assrt = new AssrtSubtitleProvider({
      token: "t",
      fetchJson: async () => {
        throw new Error("assrt temporary outage");
      },
    });
    const xunlei = new XunleiSubtitleProvider({
      fetchJson: async () => ({
        code: 0,
        data: [
          {
            cid: "XL1",
            url: "https://subtitle.v.geilijiasu.com/11/22/interstellar.srt",
            ext: "srt",
            name: "Interstellar.2014.CHS.srt",
            languages: ["简体"],
          },
        ],
      }),
    });
    const subdl = new SubdlSubtitleProvider({
      apiKey: "k",
      fetchJson: async () => ({
        status: true,
        subtitles: [{ release_name: "Interstellar.CHS", lang: "ZH", url: "/subtitle/inter.zip" }],
      }),
    });

    const composite = new CompositeSubtitleProvider({ assrt, xunlei, subdl });
    const results = await composite.search("星际穿越");
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.source)).toEqual(["xunlei", "subdl"]);

    const xunleiItem = results[0]!;
    const subdlItem = results[1]!;
    expect(composite.resolveCandidateSource(xunleiItem.id)).toBe("xunlei");
    expect(composite.resolveCandidateSource(subdlItem.id)).toBe("subdl");
    expect(await composite.detail(xunleiItem.id)).toEqual([
      { filename: "Interstellar.2014.CHS.srt", url: "https://subtitle.v.geilijiasu.com/11/22/interstellar.srt" },
    ]);
    expect(await composite.detail(subdlItem.id)).toEqual([
      { filename: "inter.zip", url: "https://dl.subdl.com/subtitle/inter.zip" },
    ]);

    // Uncached synthetic Xunlei / SubDL IDs must never fall through to assrt.net
    let assrtCalled = false;
    const coldComposite = new CompositeSubtitleProvider({
      assrt: new AssrtSubtitleProvider({
        token: "t",
        fetchJson: async () => {
          assrtCalled = true;
          return { status: 0, sub: { subs: [] } };
        },
      }),
    });
    expect(await coldComposite.detail(1_500_000_123)).toEqual([]);
    expect(await coldComposite.detail(2_000_000_123)).toEqual([]);
    expect(assrtCalled).toBe(false);
  });
});
