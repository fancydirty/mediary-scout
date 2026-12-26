import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalTmdbImageCache } from "./local-image-cache.js";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

let tempDir: string | null = null;
afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("LocalTmdbImageCache rate-limit backoff & single-flight", () => {
  it("coalesces 8 concurrent cold misses to 1 upstream fetch and serves subsequent reads from disk", async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "mediary-img-"));
    const fetchFn = vi.fn<typeof fetch>(async () =>
      new Response(VALID_PNG, {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(VALID_PNG.byteLength) },
      }),
    );
    const cache = new LocalTmdbImageCache({ rootDir: tempDir, explicitImageBaseUrl: "https://example.test/t/p", fetchFn });
    const burst = await Promise.all(Array.from({ length: 8 }, () => cache.getOrFetch("w342", "still_1.png")));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(burst.every((r) => r.kind === "ok")).toBe(true);

    // Reopen fresh L2 instance on same disk directory — zero new upstream GETs.
    const reopened = new LocalTmdbImageCache({ rootDir: tempDir, explicitImageBaseUrl: "https://example.test/t/p", fetchFn });
    const hot = await reopened.getOrFetch("w342", "still_1.png");
    expect(hot).toMatchObject({ kind: "ok", source: "disk" });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("honors HTTP 429 Retry-After backoff on proxy without hammering upstream", async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "mediary-img-429-"));
    let nowMs = 1_700_000_000_000;
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "45" } }))
      .mockResolvedValueOnce(new Response(VALID_PNG, {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(VALID_PNG.byteLength) },
      }));
    const cache = new LocalTmdbImageCache({
      rootDir: tempDir,
      explicitImageBaseUrl: "https://example.test/t/p",
      fetchFn,
      now: () => nowMs,
    });
    expect(await cache.getOrFetch("w342", "a.png")).toEqual({ kind: "upstream_error" });
    nowMs += 44_000;
    expect(await cache.getOrFetch("w342", "b.png")).toEqual({ kind: "upstream_error" });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    nowMs += 1_000;
    expect(await cache.getOrFetch("w342", "b.png")).toMatchObject({ kind: "ok", source: "explicit" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("keeps 429 rate-limit window active when an earlier concurrent direct request succeeds later", async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "mediary-img-race-"));
    let nowMs = 1_700_000_000_000;
    let resolveLateOk!: (res: Response) => void;
    let resolveFirst429!: (res: Response) => void;
    const directCalls: string[] = [];
    const proxyCalls: string[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("image.tmdb.org")) {
        directCalls.push(url);
        if (url.endsWith("/a.png")) {
          return new Promise<Response>((resolve) => { resolveFirst429 = resolve; });
        }
        if (url.endsWith("/b.png")) {
          return new Promise<Response>((resolve) => { resolveLateOk = resolve; });
        }
        throw new Error("should not hit direct during 429 window");
      }
      proxyCalls.push(url);
      return new Response(null, { status: 429, headers: { "retry-after": "60" } });
    });

    const cache = new LocalTmdbImageCache({
      rootDir: tempDir,
      proxyBaseOrigin: "https://proxy.example.test",
      fetchFn,
      now: () => nowMs,
    });

    const pA = cache.getOrFetch("w342", "a.png");
    const pB = cache.getOrFetch("w342", "b.png");
    await vi.waitFor(() => expect(directCalls).toHaveLength(2));

    // A hits 429 (Retry-After: 45s) FIRST.
    resolveFirst429(new Response(null, { status: 429, headers: { "retry-after": "45" } }));
    expect(await pA).toEqual({ kind: "upstream_error" });
    expect(proxyCalls).toHaveLength(1);

    // Earlier in-flight request B resolves 200 OK AFTER the 429 — must NOT clear rate limit!
    resolveLateOk(new Response(VALID_PNG, {
      status: 200,
      headers: { "content-type": "image/png", "content-length": String(VALID_PNG.byteLength) },
    }));
    expect(await pB).toMatchObject({ kind: "ok", source: "direct" });

    // Third request within 45s window must skip direct (still rate-limited) and proxy (still rate-limited).
    nowMs += 30_000;
    expect(await cache.getOrFetch("w342", "c.png")).toEqual({ kind: "upstream_error" });
    expect(directCalls).toHaveLength(2);
    expect(proxyCalls).toHaveLength(1);
  });

  it("coalesces concurrent GET and HEAD requests onto in-flight flights even after cooldown activates", async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "mediary-img-coalesce-"));
    let releaseSlowGet!: (res: Response) => void;
    let releaseSlowHead!: (res: Response) => void;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/trigger429.png")) {
        return new Response(null, { status: 429, headers: { "retry-after": "60" } });
      }
      if (init?.method === "HEAD") {
        return new Promise<Response>((resolve) => { releaseSlowHead = resolve; });
      }
      return new Promise<Response>((resolve) => { releaseSlowGet = resolve; });
    });
    const cache = new LocalTmdbImageCache({
      rootDir: tempDir,
      explicitImageBaseUrl: "https://example.test/t/p",
      fetchFn,
    });

    const slowGet = cache.getOrFetch("w342", "slow.png");
    const slowHead = cache.headMeta("w342", "slowhead.png");
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(2));

    // Trigger cooldown on explicit base URL via a separate key.
    expect(await cache.getOrFetch("w342", "trigger429.png")).toEqual({ kind: "upstream_error" });
    expect(fetchFn).toHaveBeenCalledTimes(3);

    // Requests for already in-flight keys must coalesce instead of short-circuiting on cooldown.
    const joinedGet = cache.getOrFetch("w342", "slow.png");
    const joinedHead = cache.headMeta("w342", "slowhead.png");
    // Allow joined callers to finish their initial disk miss probe while upstream flights are still pending.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(fetchFn).toHaveBeenCalledTimes(3);

    releaseSlowGet(new Response(VALID_PNG, {
      status: 200,
      headers: { "content-type": "image/png", "content-length": String(VALID_PNG.byteLength) },
    }));
    releaseSlowHead(new Response(null, {
      status: 200,
      headers: { "content-type": "image/png", "content-length": String(VALID_PNG.byteLength) },
    }));

    expect(await Promise.all([slowGet, joinedGet])).toEqual([
      expect.objectContaining({ kind: "ok", source: "explicit" }),
      expect.objectContaining({ kind: "ok", source: "explicit" }),
    ]);
    expect(await Promise.all([slowHead, joinedHead])).toEqual([
      expect.objectContaining({ kind: "ok", source: "explicit" }),
      expect.objectContaining({ kind: "ok", source: "explicit" }),
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
});
