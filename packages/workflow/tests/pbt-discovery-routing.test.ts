import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  CompositeResourceProvider, ConnectorManifestSchema, ExternalConnectorProvider, ProwlarrResourceProvider,
  type ConnectorQuery, type ResourceProvider, type ResourceSearchInput,
} from "../src/index.js";

const input = { keyword: "Fixture", mediaContext: { tmdbId: 42, mediaType: "anime", season: 2 }, episode: 11 } as const;
const hit = (id: number) => ({ kind: "share", brand: "115", title: "clip-" + id, url: "https://115.com/s/A" + id });
function source(id: string, results: unknown[], query?: ConnectorQuery) {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: "ok", results }));
  const provider = new ExternalConnectorProvider({
    baseUrl: "http://127.0.0.1:9876", connectorId: id, connectorLabel: "same label", revision: 7,
    channels: ["115"], fetchImpl, ...(query ? { query } : {}),
  });
  return { id, name: "same label", provider, fetchImpl };
}

it("skips unsatisfied conditions locally and negotiates episode without changing the strict v1 wire shape", async () => {
  const requires = { types: ["anime"], requires: ["season", "episode"], episode: true } as const;
  const manifest = ConnectorManifestSchema.parse({ protocol: "mediary-connector", protocolVersion: 1, name: "Fixture", version: "1.1.0",
    capabilities: { media: ["115"], subtitles: "none", mediaQuery: requires } });
  expect(manifest.capabilities.mediaQuery).toEqual(requires);
  const next = source("next", [hit(1)], manifest.capabilities.mediaQuery);
  const legacy = source("old", [], undefined);
  const other = source("other", [], { types: ["movie"] });
  const missing = source("missing", [], { requires: ["imdbId"] });
  const snap = await new CompositeResourceProvider({ providers: [legacy, next, missing, other] }).search(input);
  expect(JSON.parse(String(legacy.fetchImpl.mock.calls[0]![1]?.body))).toEqual({ keyword: input.keyword, mediaContext: input.mediaContext, channels: ["115"] });
  expect(JSON.parse(String(next.fetchImpl.mock.calls[0]![1]?.body))).toEqual({ ...input, channels: ["115"] });
  expect(missing.fetchImpl).not.toHaveBeenCalled();
  expect(other.fetchImpl).not.toHaveBeenCalled();
  expect(snap.searches).toMatchObject([{ status: "empty" }, { status: "found" }, { status: "skipped", missing: ["imdbId"] }, { status: "skipped" }]);
  expect(snap.sourceHealth?.status).toBe("degraded");
  expect((await next.provider.search({ keyword: "x" })).sourceHealth?.status).toBe("skipped");
  expect(next.fetchImpl).toHaveBeenCalledTimes(1);
});

it("retains independent identities and credits for one link, even with equal display names and reversed input", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 101, max: 200 }), fc.boolean(), async (size, reverse) => {
    const large = source("large", Array.from({ length: size }, (_, i) => hit(i)));
    const small = source("small", [hit(999), { ...hit(0), password: "pwd" }]);
    const snap = await new CompositeResourceProvider({ providers: reverse ? [large, small] : [small, large] }).search(input);
    expect(snap.candidates).toHaveLength(size + 1);
    expect(snap.candidates.slice(0, 2).map(c => c.title)).toContain("clip-999");
    const shared = snap.candidates.find(c => c.title === "clip-0")!;
    expect(shared.providerPayload.password).toBe("pwd");
    expect(shared.origins?.map(o => o.sourceId).sort()).toEqual(["large", "small"]);
    expect(shared.origins?.every(o => o.revision === 7)).toBe(true);
    expect(new Set(snap.searches?.map(result => result.sourceId))).toEqual(new Set(["large", "small"]));
  }), { examples: [[120, true], [120, false]], numRuns: 10 });
});

it("preserves independent indexers for a common magnet and refuses an unusable non-empty release list", async () => {
  const rows = ["One", "Two", "One"].map(indexer => ({ protocol: "torrent", title: "clip", indexer, infoHash: "a".repeat(40) }));
  const search = async (data: unknown[]) => new ProwlarrResourceProvider({
    baseURL: "https://fixture.example", apiKey: "private", fetchJson: async url => url.endsWith("/indexerstatus") ? [] : data,
  }).search(input);
  const snap = await search(rows);
  expect(snap.candidates).toHaveLength(1);
  expect(snap.candidates[0]!.origins?.map(o => o.upstream)).toEqual(["One", "Two"]);
  expect((await search([{ protocol: "torrent", title: "no hash" }])).searches).toMatchObject([{ status: "skipped" }]);
  expect((await search([])).searches).toMatchObject([{ status: "empty" }]);
});

it("partial or unsearched rows never become a complete negative, and don't erase another answer", async () => {
  const omitted = source("omitted", [], { requires: ["imdbId"] });
  const unneeded = source("inapplicable", [], { types: ["movie"] });
  const good = source("a", []);
  const truncated = source("many", Array.from({ length: 510 }, (_, i) => hit(i)));
  const fault: ResourceProvider = { async search(_input: ResourceSearchInput) { throw new Error("fixture"); } };
  const run = (providers: Array<{ name: string; provider: ResourceProvider }>) => new CompositeResourceProvider({ providers }).search(input);
  expect((await run([unneeded, good])).sourceHealth?.status).toBe("healthy");
  expect((await run([omitted])).sourceHealth?.status).toBe("skipped");
  expect((await run([omitted, good])).sourceHealth?.status).toBe("degraded");
  expect((await run([omitted, { name: "fault", provider: fault }])).sourceHealth?.status).toBe("unreachable");
  const snap = await run([truncated, good]);
  expect(snap.candidates).toHaveLength(500);
  expect(snap.searches).toMatchObject([{ status: "partial", received: 510, count: 500 }, { status: "empty" }]);
  expect(snap.sourceHealth?.status).toBe("degraded");
});

it("invalid query coordinates do not count as a remote failure or write source health", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const onSourceHealth = vi.fn();
  const provider = new ExternalConnectorProvider({ baseUrl: "http://127.0.0.1:9888", query: { episode: true }, fetchImpl, onSourceHealth });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 100 }), async episode => {
    for (const mediaContext of [{ tmdbId: 42, mediaType: "movie" }, { tmdbId: 42, mediaType: "tv" }] as const) {
      const result = await provider.search({ keyword: "clip", mediaContext, episode });
      expect(result.searches).toMatchObject([{ status: "skipped", reason: "unsupported_context" }]);
    }
  }), { numRuns: 5 });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(onSourceHealth).not.toHaveBeenCalled();
});

it("scopes fallback labels to the containing installation and ignores blank metadata", async () => {
  const make = (id: string) => ({ id, name: "Same", provider: new ExternalConnectorProvider({
    baseUrl: "http://127.0.0.1:9888/" + id, connectorLabel: "Same",
    fetchImpl: async () => Response.json({ status: "ok", results: [id === "left" ? hit(0) : { ...hit(0), postedAt: "" }] }),
  }) });
  const result = await new CompositeResourceProvider({ providers: [make("left"), make("right")] }).search(input);
  expect(result.candidates[0]!.origins).toEqual([{ sourceId: "left" }, { sourceId: "right" }]);
  expect(result.searches?.map(r => r.sourceId)).toEqual(["left", "right"]);
  expect(result.candidates[0]!.providerPayload.postedAt).toBeUndefined();
});
