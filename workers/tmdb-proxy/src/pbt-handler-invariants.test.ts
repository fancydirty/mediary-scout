import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { handleTmdbProxy, type EdgeCacheLike, type KvLike } from "./handler";

const options = { numRuns: 200, seed: 0x503311 };
const now = 1_800_000_000_000;
const staleBody = { source: "kv" };
const upstreamBody = { source: "upstream" };
const edgeBody = { source: "edge" };
const requests = fc.record({
  kind: fc.constantFrom("search/movie", "search/tv", "search/multi", "movie", "tv", "season"),
  id: fc.integer({ min: 1, max: 2_000_000 }),
  season: fc.nat(30),
  cache: fc.constantFrom("missing", "fresh", "at-expiry", "stale"),
  age: fc.integer({ min: 1_000, max: 86_400_000 }),
  edgeHit: fc.boolean(),
  background: fc.boolean(),
  upstream: fc.constantFrom<200 | 404 | 500 | "timeout">(200, 404, 500, "timeout"),
});

it("keeps search at the edge, passes blocking semantic 404s through, and uses stale KV only for eligible detail requests", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
  try {
    await fc.assert(fc.asyncProperty(requests, async ({ kind, id, season, cache, age, edgeHit, background, upstream }) => {
      const search = kind.startsWith("search/");
      const path = search ? `${kind}?query=title-${id}` : kind === "season" ? `tv/${id}/season/${season}` : `${kind}/${id}`;
      const envelope = JSON.stringify({ v: 1, body: JSON.stringify(staleBody), freshUntil:
        cache === "fresh" ? now + age : cache === "at-expiry" ? now : now - age });
      const kv = {
        get: vi.fn<KvLike["get"]>(async (key) => cache !== "missing" && key === path ? envelope : null),
        put: vi.fn<KvLike["put"]>(async () => {}),
      };
      const edgeCache = {
        match: vi.fn<EdgeCacheLike["match"]>(async () => edgeHit ? Response.json(edgeBody) : undefined),
        put: vi.fn<EdgeCacheLike["put"]>(async () => {}),
      };
      const originFetch = vi.fn<typeof fetch>(async () => {
        if (upstream === "timeout") throw new DOMException("simulated origin deadline", "TimeoutError");
        return Response.json(upstreamBody, { status: upstream });
      });
      const jobs: Promise<unknown>[] = [];
      const response = await handleTmdbProxy({
        request: new Request(`https://proxy.example/${path}`), token: "test-token", kv, edgeCache, originFetch,
        singleflight: new Map(), now: () => now,
        ...(background ? { waitUntil: (job: Promise<unknown>) => { jobs.push(job); } } : {}),
      });
      await Promise.all(jobs);
      const freshKvHit = !search && cache === "fresh";
      const expiredDetail = !search && (cache === "at-expiry" || cache === "stale");
      // Movie SWR already responded before the upstream verdict; only blocking
      // revalidation can pass through a 404. TV detail/season never uses SWR.
      const swr = expiredDetail && kind === "movie" && background;
      const staleOnError = expiredDetail && (upstream === 500 || upstream === "timeout");
      expect(edgeCache.match).toHaveBeenCalledOnce();
      expect(originFetch).toHaveBeenCalledTimes(Number(!edgeHit && !freshKvHit));
      expect(kv.get).toHaveBeenCalledTimes(Number(!search && !edgeHit));
      if (!search && !edgeHit) expect(kv.get).toHaveBeenCalledWith(path);
      const refreshed = !edgeHit && !freshKvHit && upstream === 200;
      expect(kv.put).toHaveBeenCalledTimes(Number(!search && refreshed));
      expect(edgeCache.put).toHaveBeenCalledTimes(Number(!edgeHit && (freshKvHit || refreshed)));
      if (!search && refreshed) {
        const [key, saved] = kv.put.mock.calls[0]!;
        expect(key).toBe(path);
        expect(JSON.parse(saved)).toMatchObject({ v: 1, body: JSON.stringify(upstreamBody) });
        expect(JSON.parse(saved).freshUntil).toBeGreaterThan(now);
      }
      const [status, marker, body] = edgeHit ? [200, "EDGE-HIT", edgeBody]
        : freshKvHit ? [200, "HIT", staleBody]
        : swr ? [200, "SWR", staleBody]
        : staleOnError ? [200, "STALE", staleBody]
        : upstream === "timeout" ? [504, "MISS", { error: "tmdb_upstream_unreachable", reason: "timeout" }]
        : [upstream, "MISS", upstreamBody];
      expect(response.status).toBe(status);
      expect(response.headers.get("X-Cache")).toBe(marker);
      expect(await response.json()).toEqual(body);
    }), options);
  } finally {
    log.mockRestore();
    network.mockRestore();
  }
});
