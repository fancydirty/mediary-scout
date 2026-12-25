import { afterEach, describe, expect, it, vi } from "vitest";
import { AssrtSubtitleProvider, SubtitleSourceHttpError } from "../src/subtitle-provider.js";
import { SubdlSubtitleProvider, sanitizeSubdlExternalPath } from "../src/subdl-provider.js";
import { CompositeSubtitleProvider, hasAnySubtitleSource } from "../src/multi-subtitle-provider.js";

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

  it("skips keyword fallback and reports rate_limited on HTTP 429 from TMDB lookup", async () => {
    const requestedUrls: string[] = [];
    const issues: Array<string | undefined> = [];
    const provider = new SubdlSubtitleProvider({
      apiKey: "subdl-test-key",
      tmdbId: 66732,
      mediaType: "movie",
      fetchJson: async (url) => {
        requestedUrls.push(url);
        throw new SubtitleSourceHttpError(429);
      },
    });

    const candidates = await provider.search("怪奇物语", (issue) => issues.push(issue));
    expect(candidates).toEqual([]);
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain("tmdb_id=66732");
    expect(issues).toEqual(["rate_limited"]);
  });
});

describe("AssrtSubtitleProvider signal forwarding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards caller AbortSignal to default fetcher and reports failure without throwing", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      seenSignal = init?.signal ?? undefined;
      return new Response(JSON.stringify({ status: 0, sub: { subs: [] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const provider = new AssrtSubtitleProvider({ token: "tok", signal: controller.signal });
    await provider.search("测试");
    expect(seenSignal).toBeDefined();
    expect(seenSignal!.aborted).toBe(false);
    controller.abort(new DOMException("cancelled", "AbortError"));
    expect(seenSignal!.aborted).toBe(true);
  });
});

describe("CompositeSubtitleProvider", () => {
  it("merges assrt and SubDL, isolates errors, and routes synthetic IDs without leaking", async () => {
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
    expect(results.map((r) => r.source)).toEqual(["subdl"]);

    const subdlItem = results[0]!;
    expect(composite.resolveCandidateSource(subdlItem.id)).toBe("subdl");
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
