import { describe, expect, it } from "vitest";
import { AssrtSubtitleProvider } from "../src/subtitle-provider.js";
import { SubdlSubtitleProvider, sanitizeSubdlExternalPath } from "../src/subdl-provider.js";
import { CompositeSubtitleProvider, hasAnySubtitleSource } from "../src/multi-subtitle-provider.js";

describe("SubdlSubtitleProvider", () => {
  it("prefers exact TMDB ID lookup, falls back to keyword search, and rejects unsafe download paths", async () => {
    const requestedUrls: string[] = [];
    const provider = new SubdlSubtitleProvider({
      apiKey: "subdl-test-key",
      tmdbId: 693134,
      mediaType: "movie",
      fetchJson: async (url) => {
        requestedUrls.push(url);
        return {
          status: true,
          subtitles: [
            {
              release_name: "Dune.Part.Two.2024.2160p.WEB-DL.CHS.ENG",
              lang: "ZH",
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

    const candidates = await provider.search("沙丘2");
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain("tmdb_id=693134");
    expect(requestedUrls[0]).toContain("languages=ZH");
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
  it("merges assrt + subdl, isolates provider errors, and routes detail by source", async () => {
    expect(hasAnySubtitleSource({})).toBe(false);
    expect(hasAnySubtitleSource({ assrtToken: "t" })).toBe(true);
    expect(hasAnySubtitleSource({ subdlApiKey: "k" })).toBe(true);

    const assrt = new AssrtSubtitleProvider({
      token: "t",
      fetchJson: async () => {
        throw new Error("assrt temporary outage");
      },
    });
    const subdl = new SubdlSubtitleProvider({
      apiKey: "k",
      fetchJson: async () => ({
        status: true,
        subtitles: [{ release_name: "Interstellar.CHS", lang: "ZH", url: "/subtitle/inter.zip" }],
      }),
    });

    const composite = new CompositeSubtitleProvider({ assrt, subdl });
    const results = await composite.search("星际穿越");
    expect(results).toHaveLength(1);
    expect(results[0]!.source).toBe("subdl");

    const subdlItem = results[0]!;
    expect(composite.resolveCandidateSource(subdlItem.id)).toBe("subdl");
    expect(await composite.detail(subdlItem.id)).toEqual([
      { filename: "inter.zip", url: "https://dl.subdl.com/subtitle/inter.zip" },
    ]);

    // Uncached synthetic SubDL ID must never fall through to assrt.net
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
    expect(await coldComposite.detail(2_000_000_123)).toEqual([]);
    expect(assrtCalled).toBe(false);
  });
});
