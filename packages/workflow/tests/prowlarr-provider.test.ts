import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ProwlarrResourceProvider, buildSupplementalProwlarrQuery, interleaveReleases } from "../src/index.js";

function provider(results: unknown, calls?: { url?: string; apiKey?: string }) {
  return new ProwlarrResourceProvider({
    baseURL: "https://prowlarr.example/",
    apiKey: "KEY123",
    now: () => "2026-06-17T00:00:00.000Z",
    fetchJson: async (url, init) => {
      if (url.endsWith("/indexerstatus")) return [];
      if (calls) {
        calls.url = url;
        calls.apiKey = init.headers["X-Api-Key"] ?? "";
      }
      return results;
    },
  });
}

describe("ProwlarrResourceProvider", () => {
  it("maps a torrent release with infoHash into a magnet candidate", async () => {
    const calls: { url?: string; apiKey?: string } = {};
    const snap = await provider(
      [
        {
          title: "Some Movie 2024 2160p",
          protocol: "torrent",
          infoHash: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
          indexer: "1337x",
          seeders: 42,
          size: 1024,
          downloadUrl: "https://1337x.example/torrent/1?passkey=SECRET_TRACKER_TOKEN",
        },
      ],
      calls,
    ).search({ keyword: "Some Movie" });

    expect(calls.apiKey).toBe("KEY123");
    expect(calls.url).toBe("https://prowlarr.example/api/v1/search?query=Some+Movie&type=search&indexerIds=-2");
    expect(snap.provider).toBe("prowlarr");
    expect(snap.candidates).toHaveLength(1);
    const c = snap.candidates[0]!;
    expect(c.type).toBe("magnet");
    expect(c.source).toBe("1337x");
    expect(c.providerPayload.url).toBe("magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01");
    expect(c.providerPayload.infoHash).toBe("abcdef0123456789abcdef0123456789abcdef01");
    expect(c.providerPayload).not.toHaveProperty("downloadUrl");
    expect(JSON.stringify(snap)).not.toContain("SECRET_TRACKER_TOKEN");
    expect(snap.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
  });

  it("uses a magnet downloadUrl when infoHash is absent and back-fills the hash", async () => {
    const snap = await provider([
      {
        title: "Show S01E01 1080p",
        protocol: "torrent",
        downloadUrl: "magnet:?xt=urn:btih:DEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF&dn=x",
        indexer: "TPB",
      },
    ]).search({ keyword: "Show" });
    const c = snap.candidates[0]!;
    expect(c.providerPayload.url).toBe("magnet:?xt=urn:btih:deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    expect(c.providerPayload.infoHash).toBe("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
  });

  it("skips torrent releases that have neither infoHash nor a magnet downloadUrl", async () => {
    const snap = await provider([
      { title: "No Hash", protocol: "torrent", downloadUrl: "https://x.example/a.torrent", indexer: "X" },
    ]).search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(0);
  });

  it("distinguishes an unsupported usenet-only result from a healthy empty response", async () => {
    const snap = await provider([
      { title: "Usenet", protocol: "usenet", infoHash: "AA", indexer: "NZB" },
    ]).search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(0);
    expect(snap.sourceHealth).toMatchObject({ status: "skipped", reason: "no_magnet" });
    expect((await provider([]).search({ keyword: "x" })).sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
  });

  it("returns an unreachable snapshot when the request fails", async () => {
    const failing = new ProwlarrResourceProvider({
      baseURL: "https://prowlarr.example",
      apiKey: "K",
      now: () => "2026-06-17T00:00:00.000Z",
      fetchJson: async () => {
        throw new Error("HTTP 500");
      },
    });
    const snap = await failing.search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(0);
    expect(snap.provider).toBe("prowlarr");
    expect(snap.sourceHealth).toMatchObject({ status: "unreachable", unhealthySources: ["Prowlarr"] });
  });
});

describe("ProwlarrResourceProvider default transport", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );
    server = undefined;
  });

  it.each([
    { status: 500, body: "[]", expected: "unreachable", errorCode: "PROWLARR_UNREACHABLE" },
    { status: 401, body: "[]", expected: "unreachable", errorCode: "PROWLARR_AUTH_FAILED" },
    { status: 403, body: "[]", expected: "unreachable", errorCode: "PROWLARR_AUTH_FAILED" },
    { status: 200, body: "<html>", expected: "protocol_error", errorCode: "PROWLARR_BAD_RESPONSE" },
    { status: 200, body: "{}", expected: "protocol_error", errorCode: "PROWLARR_BAD_RESPONSE" },
    { status: 200, body: "[{}]", expected: "protocol_error", errorCode: "PROWLARR_BAD_RESPONSE" },
  ])("reports HTTP $status body $body as $expected", async ({ status, body, expected, errorCode }) => {
    server = createServer((_request, response) => { response.writeHead(status); response.end(body); });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const provider = new ProwlarrResourceProvider({ baseURL: `http://127.0.0.1:${port}`, apiKey: "K" });
    const snapshot = await provider.search({ keyword: "x" });
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth).toMatchObject({ status: expected, unhealthySources: ["Prowlarr"], errorCode });
  });

  it("uses the pinned socket with origin-bound auth, validates release records, and separates fault and empty snapshot IDs", async () => {
    const requests = vi.fn();
    server = createServer((request, response) => {
      requests(request.headers.host, request.headers["x-api-key"], request.method, request.url);
      response.end(requests.mock.calls.length === 1 ? "[{}]" : "[]");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const lookupImpl = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    const provider = new ProwlarrResourceProvider({ baseURL: `http://indexer.invalid:${port}/prowlarr`, apiKey: "key-test", lookupImpl });
    const input = { keyword: "A & B", workflowRunId: "run1" };
    const bad = await provider.search(input);
    const empty = await provider.search(input);
    expect(bad.sourceHealth?.errorCode).toBe("PROWLARR_BAD_RESPONSE");
    expect(empty.sourceHealth?.status).toBe("healthy");
    expect(empty.candidates).toEqual([]);
    expect(empty.id).not.toBe(bad.id);
    expect(lookupImpl).toHaveBeenCalledWith("indexer.invalid", { all: true });
    expect(lookupImpl).toHaveBeenCalledTimes(3);
    const search = "/prowlarr/api/v1/search?query=A+%26+B&type=search&indexerIds=-2";
    expect(requests.mock.calls).toEqual([search, search, "/prowlarr/api/v1/indexerstatus"].map(path =>
      [`indexer.invalid:${port}`, "key-test", "GET", path]));
  });

  it("returns an empty unhealthy snapshot instead of hanging when Prowlarr never responds", async () => {
    server = createServer(() => {
      // Accept the connection but intentionally never send headers or a body.
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const provider = new ProwlarrResourceProvider({
      baseURL: `http://127.0.0.1:${port}`,
      apiKey: "K",
      requestTimeoutMs: 200,
    });

    const startedAt = Date.now();
    const snapshot = await provider.search({ keyword: "timeout" });

    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth).toMatchObject({ status: "unreachable", unhealthySources: ["Prowlarr"] });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  }, 3_000);
});

describe("ProwlarrResourceProvider bilingual originalTitle supplemental search (#398)", () => {
  it("builds supplemental queries only for CJK keywords with distinct Latin originalTitle and mirrors explicit qualifiers", () => {
    expect(buildSupplementalProwlarrQuery({ keyword: "奥本海默", originalTitle: "Oppenheimer" })).toBe("Oppenheimer");
    expect(buildSupplementalProwlarrQuery({ keyword: "沙丘2", originalTitle: "Dune: Part Two" })).toBe("Dune Part Two");
    expect(
      buildSupplementalProwlarrQuery({
        keyword: "蜘蛛侠：纵横宇宙",
        originalTitle: "Spider-Man: Across the Spider-Verse",
      }),
    ).toBe("Spider-Man Across the Spider-Verse");

    // Never fabricates SxxEyy or year on a bare title search even when mediaContext has them
    expect(
      buildSupplementalProwlarrQuery({
        keyword: "权力的游戏",
        originalTitle: "Game of Thrones",
        episode: 3,
        mediaContext: { tmdbId: 1399, mediaType: "tv", season: 8, year: 2011 },
      }),
    ).toBe("Game of Thrones");

    // Mirrors explicit English and Chinese season/episode/year modifiers
    expect(
      buildSupplementalProwlarrQuery({ keyword: "绝命毒师 S02E03", originalTitle: "Breaking Bad" }),
    ).toBe("Breaking Bad S02E03");
    expect(
      buildSupplementalProwlarrQuery({ keyword: "绝命毒师 s2", originalTitle: "Breaking Bad" }),
    ).toBe("Breaking Bad S02");
    expect(
      buildSupplementalProwlarrQuery({ keyword: "绝命毒师 S01E01-E03", originalTitle: "Breaking Bad" }),
    ).toBe("Breaking Bad S01E01-E03");
    expect(
      buildSupplementalProwlarrQuery({ keyword: "权力的游戏 第八季", originalTitle: "Game of Thrones" }),
    ).toBe("Game of Thrones S08");
    expect(
      buildSupplementalProwlarrQuery({ keyword: "权力的游戏 第十二季", originalTitle: "Game of Thrones" }),
    ).toBe("Game of Thrones S12");
    expect(
      buildSupplementalProwlarrQuery({ keyword: "绝命毒师 第二季 第三集", originalTitle: "Breaking Bad" }),
    ).toBe("Breaking Bad S02E03");
    expect(
      buildSupplementalProwlarrQuery({
        keyword: "绝命毒师 第3集",
        originalTitle: "Breaking Bad",
        mediaContext: { tmdbId: 1396, mediaType: "tv", season: 2 },
      }),
    ).toBe("Breaking Bad S02E03");
    expect(
      buildSupplementalProwlarrQuery({ keyword: "某长篇动画 第一百零八话", originalTitle: "Long Anime" }),
    ).toBe("Long Anime E108");
    expect(
      buildSupplementalProwlarrQuery({ keyword: "新蝙蝠侠 2022", originalTitle: "The Batman" }),
    ).toBe("The Batman 2022");
    expect(
      buildSupplementalProwlarrQuery({ keyword: "银翼杀手2049 2049", originalTitle: "Blade Runner 2049" }),
    ).toBe("Blade Runner 2049");
    expect(
      buildSupplementalProwlarrQuery({ keyword: "奥本海默 2160p 1080p", originalTitle: "Oppenheimer" }),
    ).toBe("Oppenheimer");

    // Non-trigger guards
    expect(buildSupplementalProwlarrQuery({ keyword: "Breaking Bad S01", originalTitle: "Breaking Bad" })).toBeNull();
    expect(buildSupplementalProwlarrQuery({ keyword: "庆余年", originalTitle: "庆余年" })).toBeNull();
    expect(buildSupplementalProwlarrQuery({ keyword: "葬送的芙莉莲", originalTitle: "葬送のフリーレン" })).toBeNull();
    expect(buildSupplementalProwlarrQuery({ keyword: "鱿鱼游戏", originalTitle: "오징어 게임" })).toBeNull();
    expect(buildSupplementalProwlarrQuery({ keyword: "绝命毒师 Breaking Bad", originalTitle: "Breaking Bad" })).toBeNull();
    expect(buildSupplementalProwlarrQuery({ keyword: "沙丘2 Dune: Part Two", originalTitle: "Dune: Part Two" })).toBeNull();
  });

  it("interleaves primary and supplemental releases 1:1 to prevent generic chart flooding and deduplicates infoHash", async () => {
    expect(interleaveReleases(["a1", "a2", "a3"], ["b1"])).toEqual(["a1", "b1", "a2", "a3"]);
    expect(interleaveReleases([], ["b1", "b2"])).toEqual(["b1", "b2"]);

    const seenUrls: string[] = [];
    const chartSpam = Array.from({ length: 300 }, (_, idx) => ({
      title: `Unrelated.Chart.Item.${idx}.1080p`,
      protocol: "torrent",
      infoHash: (idx + 1).toString(16).padStart(40, "0"),
      indexer: "CNChart",
      seeders: 10,
      size: 1_000_000,
    }));
    const sharedHash = "f".repeat(40);
    const englishHits = [
      {
        title: "Dune.Part.Two.2024.2160p.UHD.BluRay.x265",
        protocol: "torrent",
        infoHash: "e".repeat(40),
        indexer: "1337x",
        seeders: 120,
        size: 18_000_000_000,
      },
      {
        title: "Dune.Part.Two.2024.1080p.WEB-DL",
        protocol: "torrent",
        infoHash: sharedHash,
        indexer: "RARBG",
        seeders: 85,
        size: 6_000_000_000,
      },
    ];
    chartSpam.push({
      title: "沙丘2 1080p",
      protocol: "torrent",
      infoHash: sharedHash,
      indexer: "MTeam",
      seeders: 30,
      size: 6_000_000_000,
    });

    const p = new ProwlarrResourceProvider({
      baseURL: "https://prowlarr.example",
      apiKey: "KEY123",
      now: () => "2026-06-17T00:00:00.000Z",
      fetchJson: async (url) => {
        seenUrls.push(url);
        if (url.endsWith("/indexerstatus")) return [];
        const q = new URL(url).searchParams.get("query");
        if (q === "沙丘2 2024") return chartSpam;
        if (q === "Dune Part Two 2024") return englishHits;
        return [];
      },
    });

    const snap = await p.search({ keyword: "沙丘2 2024", originalTitle: "Dune: Part Two", workflowRunId: "run_bi" });

    // Exactly 2 search requests + 1 single indexerstatus check
    expect(seenUrls.filter((u) => u.includes("/api/v1/search"))).toHaveLength(2);
    expect(seenUrls.filter((u) => u.endsWith("/indexerstatus"))).toHaveLength(1);

    // 1:1 interleave puts both English scene releases inside the very top 4 rows (never buried behind 300 chart items)
    expect(snap.candidates[1]?.title).toBe("Dune.Part.Two.2024.2160p.UHD.BluRay.x265");
    expect(snap.candidates[3]?.providerPayload.infoHash).toBe(sharedHash);
    // Shared infoHash merges seeders (max 85 vs 30) and origins across both indexers
    expect(snap.candidates[3]?.providerPayload.seeders).toBe(85);
    expect(snap.candidates[3]?.origins).toEqual(
      expect.arrayContaining([
        { sourceId: "prowlarr", upstream: "RARBG" },
        { sourceId: "prowlarr", upstream: "MTeam" },
      ]),
    );
    expect(snap.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
  });

  it("handles partial failure safely: degrades when surviving leg has facts, reports unreachable/protocol_error when surviving leg has 0 facts", async () => {
    const partialWithFacts = new ProwlarrResourceProvider({
      baseURL: "https://prowlarr.example",
      apiKey: "KEY123",
      fetchJson: async (url) => {
        const q = new URL(url).searchParams.get("query");
        if (q === "奥本海默") throw new Error("HTTP 504");
        return [
          {
            title: "Oppenheimer.2023.2160p.WEB-DL",
            protocol: "torrent",
            infoHash: "a".repeat(40),
            indexer: "1337x",
            seeders: 50,
            size: 12_000_000_000,
          },
        ];
      },
    });
    const degradedSnap = await partialWithFacts.search({ keyword: "奥本海默", originalTitle: "Oppenheimer" });
    expect(degradedSnap.candidates).toHaveLength(1);
    expect(degradedSnap.candidates[0]?.title).toBe("Oppenheimer.2023.2160p.WEB-DL");
    expect(degradedSnap.sourceHealth).toMatchObject({
      status: "degraded",
      reason: "upstream",
      unhealthySources: ["Prowlarr"],
    });

    const partialZeroFacts = new ProwlarrResourceProvider({
      baseURL: "https://prowlarr.example",
      apiKey: "KEY123",
      fetchJson: async (url) => {
        const q = new URL(url).searchParams.get("query");
        if (q === "奥本海默") return [];
        throw new Error("HTTP 502");
      },
    });
    const failedSnap = await partialZeroFacts.search({ keyword: "奥本海默", originalTitle: "Oppenheimer" });
    expect(failedSnap.candidates).toEqual([]);
    expect(failedSnap.sourceHealth).toMatchObject({
      status: "unreachable",
      unhealthySources: ["Prowlarr"],
      errorCode: "PROWLARR_UNREACHABLE",
    });
  });
});
