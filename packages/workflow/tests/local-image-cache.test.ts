import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalTmdbImageCache,
  detectImageContentType,
  isAllowedTmdbImageSize,
  isSafeTmdbImageFileName,
  mapSizeForTmdbProxy,
} from "../src/index.js";

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const WEBP_BYTES = Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "latin1");

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediary-img-cache-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("LocalTmdbImageCache", () => {
  it("validates image sizes, filenames, and magic bytes strictly", () => {
    expect(isAllowedTmdbImageSize("w342")).toBe(true);
    expect(isAllowedTmdbImageSize("w1280")).toBe(true);
    expect(isAllowedTmdbImageSize("original")).toBe(false);
    expect(isAllowedTmdbImageSize("w9999")).toBe(false);
    expect(mapSizeForTmdbProxy("w154")).toBe("w342");
    expect(mapSizeForTmdbProxy("w185")).toBe("w342");
    expect(mapSizeForTmdbProxy("w500")).toBe("w500");

    expect(isSafeTmdbImageFileName("abc_123-x.jpg")).toBe(true);
    expect(isSafeTmdbImageFileName("../secret.jpg")).toBe(false);
    expect(isSafeTmdbImageFileName("a/b.jpg")).toBe(false);
    expect(isSafeTmdbImageFileName("evil.svg")).toBe(false);

    expect(detectImageContentType(JPEG_BYTES)).toBe("image/jpeg");
    expect(detectImageContentType(PNG_BYTES)).toBe("image/png");
    expect(detectImageContentType(WEBP_BYTES)).toBe("image/webp");
    expect(detectImageContentType(Buffer.from("<!doctype html><html>blocked</html>"))).toBeNull();
  });

  it("fetches direct first, coalesces concurrent misses, and serves subsequent reads from disk with 0 network calls", async () => {
    const rootDir = await makeTempDir();
    const seenUrls: string[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      seenUrls.push(String(url));
      await new Promise((r) => setTimeout(r, 15));
      return new Response(new Uint8Array(JPEG_BYTES), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    }) as unknown as typeof fetch;

    const cache = new LocalTmdbImageCache({ rootDir, fetchFn });

    // 1. Concurrent cold requests coalesce into ONE direct fetch.
    const [r1, r2, r3] = await Promise.all([
      cache.getOrFetch("w342", "poster1.jpg"),
      cache.getOrFetch("w342", "poster1.jpg"),
      cache.getOrFetch("w342", "poster1.jpg"),
    ]);
    expect(seenUrls).toEqual(["https://image.tmdb.org/t/p/w342/poster1.jpg"]);
    expect(r1.kind === "ok" && r1.source).toBe("direct");
    expect(r2.kind === "ok" && r2.contentType).toBe("image/jpeg");
    expect(r3.kind === "ok" && r3.data.equals(JPEG_BYTES)).toBe(true);

    // 2. Subsequent read hits local disk with ZERO network calls.
    const r4 = await cache.getOrFetch("w342", "poster1.jpg");
    expect(r4.kind).toBe("ok");
    if (r4.kind === "ok") {
      expect(r4.source).toBe("disk");
      expect(r4.data.equals(JPEG_BYTES)).toBe(true);
    }
    expect(seenUrls).toHaveLength(1);
  });

  it("rejects GFW-hijacked HTML on direct channel, enters cooldown, and falls back to tmdb-proxy once", async () => {
    const rootDir = await makeTempDir();
    let clockMs = 1_000_000;
    const seenUrls: string[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.startsWith("https://image.tmdb.org/")) {
        // Simulate GFW/ISP DNS-poisoned HTML hijack response
        return new Response("<html><body>Connection Reset</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response(new Uint8Array(PNG_BYTES), { status: 200, headers: { "Content-Type": "image/png" } });
    }) as unknown as typeof fetch;

    const cache = new LocalTmdbImageCache({
      rootDir,
      proxyBaseOrigin: "https://tmdb-proxy.example",
      fetchFn,
      now: () => clockMs,
      directCooldownMs: 600_000,
    });

    // First miss: tries direct (rejected HTML) -> falls back to proxy (w154 mapped to w342) and persists to disk.
    const first = await cache.getOrFetch("w154", "thumb_a.png");
    expect(first.kind).toBe("ok");
    if (first.kind === "ok") {
      expect(first.source).toBe("proxy");
      expect(first.contentType).toBe("image/png");
    }
    expect(seenUrls).toEqual([
      "https://image.tmdb.org/t/p/w154/thumb_a.png",
      "https://tmdb-proxy.example/img/t/p/w342/thumb_a.png",
    ]);

    // Second different cold image within cooldown skips direct completely!
    clockMs += 5_000;
    const second = await cache.getOrFetch("w500", "poster_b.png");
    expect(second.kind === "ok" && second.source).toBe("proxy");
    expect(seenUrls).toEqual([
      "https://image.tmdb.org/t/p/w154/thumb_a.png",
      "https://tmdb-proxy.example/img/t/p/w342/thumb_a.png",
      "https://tmdb-proxy.example/img/t/p/w500/poster_b.png",
    ]);

    // Reloading either image hits local disk with 0 network calls.
    const third = await cache.getOrFetch("w154", "thumb_a.png");
    expect(third.kind === "ok" && third.source).toBe("disk");
    expect(seenUrls).toHaveLength(3);
  });

  it("evicts oldest-mtime cached images when disk usage exceeds maxBytes", async () => {
    const rootDir = await makeTempDir();
    const bigJpeg = Buffer.concat([JPEG_BYTES, Buffer.alloc(600, 0xaa)]);
    const fetchFn = vi.fn(async () => new Response(new Uint8Array(bigJpeg), { status: 200 })) as unknown as typeof fetch;

    const cache = new LocalTmdbImageCache({
      rootDir,
      maxBytes: 1500, // fits ~2 images (613 bytes each), triggers eviction on 3rd
      evictEveryWrites: 100, // invoke manually to assert deterministically
      fetchFn,
    });

    await cache.getOrFetch("w342", "old.jpg");
    await cache.getOrFetch("w342", "mid.jpg");
    await cache.getOrFetch("w342", "new.jpg");

    // Set deterministic mtimes: old < mid < new
    const baseSec = Math.floor(Date.now() / 1000) - 300;
    await utimes(path.join(rootDir, "w342", "old.jpg"), baseSec, baseSec);
    await utimes(path.join(rootDir, "w342", "mid.jpg"), baseSec + 100, baseSec + 100);
    await utimes(path.join(rootDir, "w342", "new.jpg"), baseSec + 200, baseSec + 200);

    const evicted = await cache.evictIfNeeded();
    expect(evicted.removedFiles).toBe(1);
    const remaining = await readdir(path.join(rootDir, "w342"));
    expect(remaining.sort()).toEqual(["mid.jpg", "new.jpg"]);
  });

  it("caches 404 briefly to avoid hammering upstream and rejects invalid paths before fetch", async () => {
    const rootDir = await makeTempDir();
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls += 1;
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const cache = new LocalTmdbImageCache({ rootDir, fetchFn });
    expect((await cache.getOrFetch("original", "a.jpg")).kind).toBe("invalid");
    expect((await cache.getOrFetch("w342", "../a.jpg")).kind).toBe("invalid");
    expect(calls).toBe(0);

    expect((await cache.getOrFetch("w342", "missing.jpg")).kind).toBe("not_found");
    const callsAfterFirst = calls;
    expect((await cache.getOrFetch("w342", "missing.jpg")).kind).toBe("not_found");
    expect(calls).toBe(callsAfterFirst);

    // Direct 404 + proxy transient failure must return upstream_error WITHOUT negative-caching 404.
    let attempt = 0;
    const mixedFetch = vi.fn(async (url: string | URL | Request) => {
      attempt += 1;
      const u = String(url);
      if (u.startsWith("https://image.tmdb.org/")) {
        return new Response("Not Found", { status: 404 });
      }
      if (attempt <= 2) {
        return new Response("Bad Gateway", { status: 502 });
      }
      return new Response(new Uint8Array(JPEG_BYTES), { status: 200 });
    }) as unknown as typeof fetch;
    const cache2 = new LocalTmdbImageCache({ rootDir, fetchFn: mixedFetch });
    expect((await cache2.getOrFetch("w342", "flaky_proxy.jpg")).kind).toBe("upstream_error");
    const recovered = await cache2.getOrFetch("w342", "flaky_proxy.jpg");
    expect(recovered.kind).toBe("ok");

    // headMeta uses HTTP HEAD on cold misses without writing to disk, and serves disk metadata once cached.
    const headMethods: string[] = [];
    const headFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      headMethods.push(init?.method ?? "GET");
      if (init?.method === "HEAD") {
        return new Response(null, { status: 200, headers: { "Content-Type": "image/jpeg", "Content-Length": "13" } });
      }
      return new Response(new Uint8Array(JPEG_BYTES), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    }) as unknown as typeof fetch;
    const headDir = await makeTempDir();
    const headCache = new LocalTmdbImageCache({ rootDir: headDir, fetchFn: headFetch });
    const coldHead = await headCache.headMeta("w342", "probe.jpg");
    expect(coldHead).toEqual({ kind: "ok", contentType: "image/jpeg", contentLength: 13, source: "direct" });
    expect(headMethods).toEqual(["HEAD"]);
    await headCache.getOrFetch("w342", "probe.jpg");
    const warmHead = await headCache.headMeta("w342", "probe.jpg");
    expect(warmHead).toEqual({ kind: "ok", contentType: "image/jpeg", contentLength: JPEG_BYTES.byteLength, source: "disk" });
    expect(headMethods).toEqual(["HEAD", "GET"]);
  });
});
