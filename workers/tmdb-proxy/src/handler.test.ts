import { describe, it, expect, vi } from "vitest";
import {
  IsolateRateLimiter,
  MOVIE_TTL_SECONDS,
  SHORT_TTL_SECONDS,
  STALE_TAIL_SECONDS,
  TV_CREDITS_TTL_SECONDS,
  TV_SEASON_TTL_SECONDS,
  getTrendingFeeds,
  handleTmdbProxy,
  runScheduledRefresh,
  type EdgeCacheLike,
  type KvLike,
} from "./handler";

function fakeEdgeCache(): EdgeCacheLike & { entries: Map<string, Response> } {
  const entries = new Map<string, Response>();
  return {
    entries,
    async match(req) {
      const key = typeof req === "string" ? req : req.url;
      const hit = entries.get(key);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      const key = typeof req === "string" ? req : req.url;
      entries.set(key, res.clone());
    },
  };
}

function fakeKv(initial: Record<string, string> = {}): KvLike & { puts: Array<{ key: string; ttl: number | undefined }> } {
  const store = new Map(Object.entries(initial));
  const puts: Array<{ key: string; ttl: number | undefined }> = [];
  return {
    puts,
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value, options) {
      store.set(key, value);
      puts.push({ key, ttl: options?.expirationTtl });
    },
  };
}

describe("handleTmdbProxy — proxy & guards", () => {
  it("rejects non-GET with 405", async () => {
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278", { method: "POST" }),
      kv: fakeKv(),
      token: "authorkey",
      originFetch: async () => new Response("{}"),
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
  });

  it("rejects non-allowlisted paths with 404", async () => {
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/account/secret"),
      kv: fakeKv(),
      token: "authorkey",
      originFetch: async () => new Response("{}"),
    });
    expect(res.status).toBe(404);
  });

  it("proxies an allowlisted path, injecting the author bearer token", async () => {
    let seenUrl = "";
    let seenAuth = "";
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278?language=zh-CN"),
      kv: fakeKv(),
      token: "authorkey",
      originFetch: async (url, init) => {
        seenUrl = String(url);
        seenAuth = (init?.headers as Record<string, string>)?.Authorization ?? "";
        return new Response(JSON.stringify({ id: 278 }), { status: 200 });
      },
    });
    expect(res.status).toBe(200);
    expect(seenUrl).toBe("https://api.themoviedb.org/3/movie/278?language=zh-CN");
    expect(seenAuth).toBe("Bearer authorkey");
    expect(await res.json()).toEqual({ id: 278 });
  });

  it("passes through TMDB non-2xx without caching", async () => {
    const kv = fakeKv();
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv,
      token: "authorkey",
      originFetch: async () => new Response('{"status_message":"invalid"}', { status: 401 }),
    });
    expect(res.status).toBe(401);
    expect(kv.puts).toHaveLength(0);
  });
});

describe("handleTmdbProxy — KV cache", () => {
  it("caches a 2xx body and serves the second call from KV without hitting origin", async () => {
    const kv = fakeKv();
    let originCalls = 0;
    const call = () =>
      handleTmdbProxy({
        request: new Request("https://w.example/movie/278?language=zh-CN"),
        kv,
        token: "authorkey",
        originFetch: async () => {
          originCalls += 1;
          return new Response(JSON.stringify({ id: 278 }), { status: 200 });
        },
      });

    const first = await call();
    expect(first.headers.get("X-Cache")).toBe("MISS");
    const second = await call();
    expect(second.headers.get("X-Cache")).toBe("HIT");
    expect(await second.json()).toEqual({ id: 278 });
    expect(originCalls).toBe(1);
  });

  it("uses tiered TTLs for movie (30d), tv credits (7d), tv season (6h), and short paths (2h)", async () => {
    const movieKv = fakeKv();
    await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv: movieKv,
      token: "k",
      originFetch: async () => new Response("{}", { status: 200 }),
    });
    const tvSeasonKv = fakeKv();
    await handleTmdbProxy({
      request: new Request("https://w.example/tv/1399/season/1"),
      kv: tvSeasonKv,
      token: "k",
      originFetch: async () => new Response("{}", { status: 200 }),
    });
    const tvCreditsKv = fakeKv();
    await handleTmdbProxy({
      request: new Request("https://w.example/tv/1399?append_to_response=credits&language=zh-CN"),
      kv: tvCreditsKv,
      token: "k",
      originFetch: async () => new Response("{}", { status: 200 }),
    });
    // Physical TTL = freshness window + the 14d stale tail kept for outage fallback.
    expect(movieKv.puts[0]?.ttl).toBe(MOVIE_TTL_SECONDS + STALE_TAIL_SECONDS);
    expect(tvSeasonKv.puts[0]?.ttl).toBe(TV_SEASON_TTL_SECONDS + STALE_TAIL_SECONDS);
    expect(tvCreditsKv.puts[0]?.ttl).toBe(TV_CREDITS_TTL_SECONDS + STALE_TAIL_SECONDS);
  });

  it("normalizes query order so the cache key is stable", async () => {
    const kv = fakeKv();
    let originCalls = 0;
    const fetchOnce: typeof fetch = async () => {
      originCalls += 1;
      return new Response("{}", { status: 200 });
    };
    await handleTmdbProxy({ request: new Request("https://w.example/movie/1?a=1&b=2"), kv, token: "k", originFetch: fetchOnce });
    await handleTmdbProxy({ request: new Request("https://w.example/movie/1?b=2&a=1"), kv, token: "k", originFetch: fetchOnce });
    expect(originCalls).toBe(1);
  });
});

describe("handleTmdbProxy — upstream flap absorption (timeout + stale fallback)", () => {
  // 2026-07-16 incident: TMDB's origin flapped for 1h+ — the worker's origin
  // fetch hung with NO timeout, every live-fetch path stalled until the client
  // gave up, and (search having no stale to fall back on) every default-config
  // instance's search crashed. These tests pin the absorption contract.

  /** An origin that never answers but honors AbortSignal — proves the handler
   *  actually wires a timeout signal into originFetch. */
  const hangingFetch: typeof fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      const signal = (init as RequestInit | undefined)?.signal;
      if (!signal) {
        reject(new Error("handler passed no AbortSignal to originFetch"));
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason));
    });

  function envelope(body: string, freshUntil: number): string {
    return JSON.stringify({ v: 1, freshUntil, body });
  }

  it("cold MISS + hanging origin → fast 504 JSON error, bounded by the injected timeout", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const started = Date.now();
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/search/multi?query=bebop", {
        headers: { Origin: "https://mediaryscout.app" },
      }),
      kv: fakeKv(),
      token: "k",
      originFetch: hangingFetch,
      upstreamTimeoutMs: 20,
    });
    expect(res.status).toBe(504);
    expect(Date.now() - started).toBeLessThan(2000);
    // Exact body: a stable public contract — an enum reason, and NO raw error
    // detail (a public endpoint must not leak internal runtime strings).
    expect(await res.json()).toEqual({ error: "tmdb_upstream_unreachable", reason: "timeout" });
    // The failure must stay debuggable from the landing site (CORS on error branch).
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://mediaryscout.app");
    // Server-side log keeps the failing endpoint + a coarse error kind, and
    // NEVER query values or the raw error string (some runtimes embed the full
    // request URL — and thus user search terms — in error messages).
    const logged = errSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("search/multi");
    expect(logged).toContain("TimeoutError");
    expect(logged).not.toContain("bebop");
    expect(logged).not.toContain("aborted"); // fragment of the raw message
    errSpy.mockRestore();
  });

  it("stale envelope + failing origin → serves the stale body with X-Cache: STALE", async () => {
    const kv = fakeKv({ "movie/278": envelope('{"id":278}', 1_000) });
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv,
      token: "k",
      originFetch: hangingFetch,
      upstreamTimeoutMs: 20,
      now: () => 2_000,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Cache")).toBe("STALE");
    expect(await res.json()).toEqual({ id: 278 });
  });

  it("stale envelope + origin 5xx/429 → STALE; semantic 404 passes through instead", async () => {
    for (const status of [500, 503, 429]) {
      const kv = fakeKv({ "movie/278": envelope('{"id":278}', 1_000) });
      const res = await handleTmdbProxy({
        request: new Request("https://w.example/movie/278"),
        kv,
        token: "k",
        originFetch: async () => new Response("upstream sad", { status }),
        now: () => 2_000,
      });
      expect(res.headers.get("X-Cache")).toBe("STALE");
      expect(await res.json()).toEqual({ id: 278 });
    }
    // A real TMDB 404 is an answer, not an outage — never masked by stale data.
    const kv = fakeKv({ "movie/278": envelope('{"id":278}', 1_000) });
    const notFound = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv,
      token: "k",
      originFetch: async () => new Response('{"status_message":"gone"}', { status: 404 }),
      now: () => 2_000,
    });
    expect(notFound.status).toBe(404);
  });

  it("stale envelope + healthy origin → refreshes: MISS response and a rewritten envelope", async () => {
    const kv = fakeKv({ "movie/278": envelope('{"id":1}', 1_000) });
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv,
      token: "k",
      originFetch: async () => new Response('{"id":2}', { status: 200 }),
      now: () => 2_000,
    });
    expect(res.headers.get("X-Cache")).toBe("MISS");
    expect(await res.json()).toEqual({ id: 2 });
    const stored = JSON.parse((await kv.get("movie/278"))!);
    expect(stored).toMatchObject({ v: 1, body: '{"id":2}' });
    expect(stored.freshUntil).toBe(2_000 + MOVIE_TTL_SECONDS * 1000);
  });

  it("fresh envelope → HIT without touching origin", async () => {
    const kv = fakeKv({ "movie/278": envelope('{"id":278}', 10_000) });
    let originCalls = 0;
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv,
      token: "k",
      originFetch: async () => {
        originCalls += 1;
        return new Response("{}", { status: 200 });
      },
      now: () => 2_000,
    });
    expect(res.headers.get("X-Cache")).toBe("HIT");
    expect(await res.json()).toEqual({ id: 278 });
    expect(originCalls).toBe(0);
  });

  it("legacy raw KV value (pre-envelope) still serves as HIT without populating edgeCache", async () => {
    const kv = fakeKv({ "movie/278": '{"id":278}' });
    const edgeCache = fakeEdgeCache();
    const pending: Promise<unknown>[] = [];
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv,
      edgeCache,
      waitUntil: (p) => pending.push(p),
      token: "k",
      originFetch: async () => new Response("SHOULD_NOT_FETCH", { status: 500 }),
    });
    await Promise.all(pending);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Cache")).toBe("HIT");
    expect(await res.json()).toEqual({ id: 278 });
    expect(edgeCache.entries.size).toBe(0);
  });

  it("a successful MISS writes an envelope whose physical TTL = fresh TTL + 14d stale tail", async () => {
    const kv = fakeKv();
    await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv,
      token: "k",
      originFetch: async () => new Response('{"id":278}', { status: 200 }),
      now: () => 2_000,
    });
    expect(kv.puts[0]?.ttl).toBe(MOVIE_TTL_SECONDS + STALE_TAIL_SECONDS);
    const stored = JSON.parse((await kv.get("movie/278"))!);
    expect(stored).toMatchObject({ v: 1, body: '{"id":278}' });
  });

  it("/img with a hanging origin → fast 502, no-store", async () => {
    const started = Date.now();
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w342/abc.jpg"),
      kv: fakeKv(),
      token: "k",
      originFetch: hangingFetch,
      upstreamTimeoutMs: 20,
    });
    expect(res.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("trending discovery", () => {
  it("anime feed = recent (first_air_date rolls to <year-1>-01-01) + vote_count.gte=50, matching the frontend", () => {
    const now = new Date("2026-07-04T00:00:00Z");
    const feeds = getTrendingFeeds(now);
    expect(feeds[0]).toBe("trending/movie/week?language=zh-CN");
    expect(feeds[1]).toBe("trending/tv/week?language=zh-CN");
    const animeParams = new URL(`https://x/${feeds[2]}`).searchParams;
    expect(animeParams.get("first_air_date.gte")).toBe("2025-01-01");
    expect(animeParams.get("vote_count.gte")).toBe("50");
    expect(animeParams.get("include_adult")).toBe("false");
    expect(animeParams.get("with_original_language")).toBe("ja");
    expect(animeParams.get("with_genres")).toBe("16");
    expect(animeParams.get("sort_by")).toBe("popularity.desc");
  });

  it("allows the trending/ prefix (was 404)", async () => {
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/trending/movie/week?language=zh-CN"),
      kv: fakeKv(),
      token: "k",
      originFetch: async () => new Response(JSON.stringify({ results: [] }), { status: 200 }),
    });
    expect(res.status).toBe(200);
  });

  it("runScheduledRefresh writes every feed to KV under its cacheKey with a 25h TTL, and the frontend then reads a HIT", async () => {
    const kv = fakeKv();
    await runScheduledRefresh({
      kv,
      token: "k",
      originFetch: async () => new Response(JSON.stringify({ results: [{ id: 1 }] }), { status: 200 }),
    });
    expect(kv.puts).toHaveLength(getTrendingFeeds().length);
    for (const put of kv.puts) {
      expect(put.ttl).toBe(25 * 60 * 60 + 14 * 24 * 60 * 60);
    }
    expect(kv.puts[0]!.key.startsWith("trending/movie/week")).toBe(true);

    // A subsequent frontend request for the same feed must serve the warmed KV
    // entry WITHOUT hitting origin — proving the Cron key === proxy key.
    const hit = await handleTmdbProxy({
      request: new Request(`https://w.example/${getTrendingFeeds()[0]}`),
      kv,
      token: "k",
      originFetch: async () => new Response("SHOULD_NOT_FETCH", { status: 500 }),
    });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("X-Cache")).toBe("HIT");
  });

  it("a reactive MISS on a trending feed caches with the 25h TTL, not the 1h short TTL", async () => {
    // Cold KV (cron delayed / right after deploy): the feed is fetched reactively.
    // It must still get the daily-cadence TTL, else the proxy re-hits TMDB hourly.
    const kv = fakeKv();
    await handleTmdbProxy({
      request: new Request(`https://w.example/${getTrendingFeeds()[1]}`), // trending/tv/week
      kv,
      token: "k",
      originFetch: async () => new Response(JSON.stringify({ results: [] }), { status: 200 }),
    });
    expect(kv.puts[0]?.ttl).toBe(25 * 60 * 60 + 14 * 24 * 60 * 60);

    // The DYNAMIC anime feed (first_air_date.gte rolls yearly) must get the same
    // daily TTL on a reactive MISS — isTrendingFeedRequest recomputes the feeds,
    // so the rolling date must still be recognized as a trending feed.
    const animeKv = fakeKv();
    await handleTmdbProxy({
      request: new Request(`https://w.example/${getTrendingFeeds()[2]}`), // discover/tv anime
      kv: animeKv,
      token: "k",
      originFetch: async () => new Response(JSON.stringify({ results: [] }), { status: 200 }),
    });
    expect(animeKv.puts[0]?.ttl).toBe(25 * 60 * 60 + 14 * 24 * 60 * 60);

    // A non-feed discover/tv call keeps its ordinary short TTL (feed-specific, not
    // a blanket discover override).
    const other = fakeKv();
    await handleTmdbProxy({
      request: new Request("https://w.example/discover/tv?with_genres=99"),
      kv: other,
      token: "k",
      originFetch: async () => new Response("{}", { status: 200 }),
    });
    expect(other.puts[0]?.ttl).toBe(SHORT_TTL_SECONDS + STALE_TAIL_SECONDS);
  });

  it("runScheduledRefresh skips a feed whose origin fetch fails (never aborts the rest)", async () => {
    const kv = fakeKv();
    await runScheduledRefresh({
      kv,
      token: "k",
      originFetch: async () => new Response("nope", { status: 500 }),
    });
    expect(kv.puts).toHaveLength(0);
  });
});

describe("poster image proxy", () => {
  it("proxies an allowlisted poster path, passing body/Content-Type through with an immutable Cache-Control", async () => {
    let seenUrl = "";
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w342/abc123.jpg"),
      kv: fakeKv(),
      token: "authorkey",
      originFetch: async (url) => {
        seenUrl = String(url);
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      },
    });
    expect(res.status).toBe(200);
    expect(seenUrl).toBe("https://image.tmdb.org/t/p/w342/abc123.jpg");
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
  });

  it("rejects sizes outside the allowlist (original, w9999) with 404 and never hits origin", async () => {
    let originCalls = 0;
    const originFetch: typeof fetch = async () => {
      originCalls += 1;
      return new Response("nope", { status: 200 });
    };
    for (const path of ["/img/t/p/original/abc.jpg", "/img/t/p/w9999/abc.jpg"]) {
      const res = await handleTmdbProxy({
        request: new Request(`https://w.example${path}`),
        kv: fakeKv(),
        token: "k",
        originFetch,
      });
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(originCalls).toBe(0);
  });

  it("rejects path shenanigans (traversal, non-t/p shapes) with 404 and never hits origin", async () => {
    let originCalls = 0;
    const originFetch: typeof fetch = async () => {
      originCalls += 1;
      return new Response("nope", { status: 200 });
    };
    for (const path of ["/img/t/p/w342/../../secret", "/img/x/y/z.jpg"]) {
      const res = await handleTmdbProxy({
        request: new Request(`https://w.example${path}`),
        kv: fakeKv(),
        token: "k",
        originFetch,
      });
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(originCalls).toBe(0);
  });

  it("rejects POST to an img path with 405 (existing method gate fires first)", async () => {
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w342/abc.jpg", { method: "POST" }),
      kv: fakeKv(),
      token: "k",
      originFetch: async () => new Response("nope", { status: 200 }),
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
  });

  it("proxies w1280 backdrop images and supports HEAD probes for Emby clients", async () => {
    let seenUrl = "";
    let seenMethod = "";
    const getRes = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w1280/back_01.jpg"),
      kv: fakeKv(),
      token: "k",
      originFetch: async (url, init) => {
        seenUrl = String(url);
        seenMethod = init?.method ?? "GET";
        return new Response(new Uint8Array([0xff, 0xd8]), {
          status: 200,
          headers: { "Content-Type": "image/jpeg", "Content-Length": "2" },
        });
      },
    });
    expect(getRes.status).toBe(200);
    expect(seenUrl).toBe("https://image.tmdb.org/t/p/w1280/back_01.jpg");
    expect(seenMethod).toBe("GET");

    const headRes = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w500/poster_01.jpg", { method: "HEAD" }),
      kv: fakeKv(),
      token: "k",
      originFetch: async (url, init) => {
        seenUrl = String(url);
        seenMethod = init?.method ?? "GET";
        return new Response(null, {
          status: 200,
          headers: { "Content-Type": "image/jpeg", "Content-Length": "4096" },
        });
      },
    });
    expect(headRes.status).toBe(200);
    expect(seenUrl).toBe("https://image.tmdb.org/t/p/w500/poster_01.jpg");
    expect(seenMethod).toBe("HEAD");
    expect(headRes.headers.get("Content-Length")).toBe("4096");
    expect(headRes.body).toBeNull();
  });

  it("allows underscores in filenames (future-proofing)", async () => {
    let seenUrl = "";
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w342/abc_123.jpg"),
      kv: fakeKv(),
      token: "k",
      originFetch: async (url) => {
        seenUrl = String(url);
        return new Response(new Uint8Array([0xff]), { status: 200 });
      },
    });
    expect(res.status).toBe(200);
    expect(seenUrl).toBe("https://image.tmdb.org/t/p/w342/abc_123.jpg");
  });

  it("does NOT cache non-OK image responses (no-store, not immutable)", async () => {
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w342/valid_shape.jpg"),
      kv: fakeKv(),
      token: "k",
      originFetch: async () => new Response("nope", { status: 404 }),
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("CORS for the landing site", () => {
  it("echoes an allowlisted Origin and sets Vary: Origin", async () => {
    // build deps exactly like neighboring tests do, with KV pre-seeded:
    // key "trending/movie/week?language=zh-CN" -> "{\"ok\":1}"
    const kv = fakeKv({ "trending/movie/week?language=zh-CN": '{"ok":1}' });
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/trending/movie/week?language=zh-CN", {
        headers: { Origin: "https://mediary.dirtyfancy.sbs" },
      }),
      kv,
      token: "t",
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://mediary.dirtyfancy.sbs");
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("does NOT set CORS for an unknown Origin, but still varies on Origin", async () => {
    const kv = fakeKv({ "trending/movie/week?language=zh-CN": '{"ok":1}' });
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/trending/movie/week?language=zh-CN", {
        headers: { Origin: "https://evil.example" },
      }),
      kv,
      token: "t",
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    // CORS spec: caches must be told the response varies by Origin even when
    // no ACAO is emitted, else a cached no-ACAO response poisons allowed origins.
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("sets CORS on the MISS path too (cold KV, allowlisted Origin)", async () => {
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/trending/movie/week?language=zh-CN", {
        headers: { Origin: "https://mediary.dirtyfancy.sbs" },
      }),
      kv: fakeKv(),
      token: "t",
      originFetch: async () => new Response('{"ok":1}', { status: 200 }),
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://mediary.dirtyfancy.sbs");
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("sets neither ACAO nor Vary when the request has no Origin header", async () => {
    const kv = fakeKv({ "trending/movie/week?language=zh-CN": '{"ok":1}' });
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/trending/movie/week?language=zh-CN"),
      kv,
      token: "t",
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Vary")).toBeNull();
  });

  it("echoes ACAO + Vary on the 405 branch for an allowlisted Origin (inspectable error, not an opaque CORS TypeError)", async () => {
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278", {
        method: "POST",
        headers: { Origin: "https://mediary.dirtyfancy.sbs" },
      }),
      kv: fakeKv(),
      token: "t",
      originFetch: async () => new Response("{}"),
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://mediary.dirtyfancy.sbs");
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("echoes ACAO + Vary on the 404 branch for an allowlisted Origin hitting a non-allowlisted path", async () => {
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/account/secret", {
        headers: { Origin: "https://mediary.dirtyfancy.sbs" },
      }),
      kv: fakeKv(),
      token: "t",
      originFetch: async () => new Response("{}"),
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://mediary.dirtyfancy.sbs");
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("echoes ACAO for the new mediaryscout.app origin (domain migration)", async () => {
    const kv = fakeKv({ "trending/movie/week?language=zh-CN": '{"ok":1}' });
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/trending/movie/week?language=zh-CN", {
        headers: { Origin: "https://mediaryscout.app" },
      }),
      kv,
      token: "t",
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://mediaryscout.app");
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("sets neither ACAO nor Vary on a 404 when the request has no Origin header", async () => {
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/account/secret"),
      kv: fakeKv(),
      token: "t",
      originFetch: async () => new Response("{}"),
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Vary")).toBeNull();
  });
});

describe("edge cache, multi-token pool, and isolate rate limiting", () => {
  it("serves hot JSON from edgeCache without touching KV and re-applies CORS per caller Origin", async () => {
    const edgeCache = fakeEdgeCache();
    let kvGets = 0;
    const baseKv = fakeKv();
    const kv: KvLike = {
      async get(key) {
        kvGets += 1;
        return baseKv.get(key);
      },
      put: baseKv.put,
    };
    const pending: Promise<unknown>[] = [];

    const r1 = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278?language=zh-CN", {
        headers: { Origin: "https://evil.example" },
      }),
      kv,
      edgeCache,
      waitUntil: (p) => pending.push(p),
      token: "k1",
      originFetch: async () => new Response('{"id":278}', { status: 200 }),
    });
    await Promise.all(pending);
    expect(r1.headers.get("X-Cache")).toBe("MISS");
    expect(r1.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(kvGets).toBe(1);

    // Second request from an allowlisted Origin hits edgeCache (0 KV reads!) and gets its own ACAO.
    const r2 = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278?language=zh-CN", {
        headers: { Origin: "https://mediaryscout.app" },
      }),
      kv,
      edgeCache,
      token: "k1",
      originFetch: async () => new Response("SHOULD_NOT_CALL", { status: 500 }),
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-Cache")).toBe("EDGE-HIT");
    expect(r2.headers.get("Access-Control-Allow-Origin")).toBe("https://mediaryscout.app");
    expect(await r2.json()).toEqual({ id: 278 });
    expect(kvGets).toBe(1);
  });

  it("serves cached images from edgeCache and never lets HEAD poison GET cache", async () => {
    const edgeCache = fakeEdgeCache();
    let originCalls = 0;
    const pending: Promise<unknown>[] = [];
    const originFetch: typeof fetch = async (_url, init) => {
      originCalls += 1;
      if (init?.method === "HEAD") {
        return new Response(null, { status: 200, headers: { "Content-Type": "image/jpeg", "Content-Length": "4" } });
      }
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg", "Content-Length": "4" },
      });
    };

    // HEAD first must NOT populate an empty body into edgeCache
    const head1 = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w342/pic.jpg", { method: "HEAD" }),
      kv: fakeKv(),
      edgeCache,
      waitUntil: (p) => pending.push(p),
      token: "k",
      originFetch,
    });
    await Promise.all(pending);
    expect(head1.status).toBe(200);
    expect(edgeCache.entries.size).toBe(0);

    // GET populates edgeCache; next GET and HEAD both serve EDGE-HIT with 0 origin calls
    const get1 = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w342/pic.jpg"),
      kv: fakeKv(),
      edgeCache,
      waitUntil: (p) => pending.push(p),
      token: "k",
      originFetch,
    });
    await Promise.all(pending);
    expect(get1.status).toBe(200);
    expect(originCalls).toBe(2);

    const get2 = await handleTmdbProxy({
      request: new Request("https://w.example/img/t/p/w342/pic.jpg"),
      kv: fakeKv(),
      edgeCache,
      token: "k",
      originFetch,
    });
    expect(get2.headers.get("X-Cache")).toBe("EDGE-HIT");
    expect(new Uint8Array(await get2.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
    expect(originCalls).toBe(2);
  });

  it("rotates to the next TMDB token when the first token receives HTTP 429", async () => {
    const usedTokens: string[] = [];
    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/550"),
      kv: fakeKv(),
      token: "tok_a",
      extraTokens: ["tok_b"],
      originFetch: async (_url, init) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
        usedTokens.push(auth);
        if (usedTokens.length === 1) {
          return new Response('{"status_message":"rate limited"}', { status: 429 });
        }
        return new Response('{"id":550}', { status: 200 });
      },
    });
    expect(res.status).toBe(200);
    expect(usedTokens).toHaveLength(2);
    expect(new Set(usedTokens).size).toBe(2);
    expect(await res.json()).toEqual({ id: 550 });
  });

  it("enforces gentle per-IP rate limiting with 429 + Retry-After + CORS when threshold exceeded", async () => {
    const limiter = new IsolateRateLimiter();
    const rateLimitConfig = { windowMs: 60_000, jsonMaxPerWindow: 2, imgMaxPerWindow: 2 };
    const mk = () =>
      handleTmdbProxy({
        request: new Request("https://w.example/movie/278", {
          headers: { "CF-Connecting-IP": "1.2.3.4", Origin: "https://mediaryscout.app" },
        }),
        kv: fakeKv({ "movie/278": '{"id":278}' }),
        token: "k",
        rateLimiter: limiter,
        rateLimitConfig,
        now: () => 10_000,
      });

    expect((await mk()).status).toBe(200);
    expect((await mk()).status).toBe(200);
    const blocked = await mk();
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(blocked.headers.get("Access-Control-Allow-Origin")).toBe("https://mediaryscout.app");
  });

  it("keys edge cache on the incoming request origin, refuses caching 204 images, narrows credits TTL, and isolates img/json rate domains", async () => {
    // 1. Edge cache keys use the incoming request origin (same zone for Cloudflare Cache API).
    const edgeCache = fakeEdgeCache();
    const pending: Promise<unknown>[] = [];
    await handleTmdbProxy({
      request: new Request("https://tmdb-proxy.mediaryscout.app/movie/550"),
      kv: fakeKv(),
      edgeCache,
      waitUntil: (p) => pending.push(p),
      token: "k",
      originFetch: async () => new Response('{"id":550}', { status: 200 }),
    });
    await Promise.all(pending);
    expect([...edgeCache.entries.keys()]).toEqual(["https://tmdb-proxy.mediaryscout.app/__edge-cache/api/movie/550"]);

    // 2. Non-200 2xx image (204) is never written to edgeCache and returns Cache-Control: no-store.
    const imgEdge = fakeEdgeCache();
    const imgPending: Promise<unknown>[] = [];
    const img204 = await handleTmdbProxy({
      request: new Request("https://tmdb-proxy.mediaryscout.app/img/t/p/w342/empty.jpg"),
      kv: fakeKv(),
      edgeCache: imgEdge,
      waitUntil: (p) => imgPending.push(p),
      token: "k",
      originFetch: async () => new Response(null, { status: 204 }),
    });
    await Promise.all(imgPending);
    expect(img204.status).toBe(204);
    expect(img204.headers.get("Cache-Control")).toBe("no-store");
    expect(imgEdge.entries.size).toBe(0);

    // 3. Only `tv/<id>?append_to_response=credits` gets the 7d credits TTL; other append values stay on SHORT_TTL_SECONDS.
    const creditsKv = fakeKv();
    await handleTmdbProxy({
      request: new Request("https://w.example/tv/1396?append_to_response=credits&language=zh-CN"),
      kv: creditsKv,
      token: "k",
      originFetch: async () => new Response('{"id":1396}', { status: 200 }),
    });
    expect(creditsKv.puts[0]?.ttl).toBe(7 * 24 * 60 * 60 + STALE_TAIL_SECONDS);

    const videosKv = fakeKv();
    await handleTmdbProxy({
      request: new Request("https://w.example/tv/1396?append_to_response=videos&language=zh-CN"),
      kv: videosKv,
      token: "k",
      originFetch: async () => new Response('{"id":1396}', { status: 200 }),
    });
    expect(videosKv.puts[0]?.ttl).toBe(SHORT_TTL_SECONDS + STALE_TAIL_SECONDS);

    // 4. Full `img:` bucket table must never reject `json:` requests, and rejects extra `img:` IPs in O(1).
    const smallLimiter = new IsolateRateLimiter(2);
    expect(smallLimiter.check("img:1.1.1.1", 10, 60_000, 1000).allowed).toBe(true);
    expect(smallLimiter.check("img:2.2.2.2", 10, 60_000, 1000).allowed).toBe(true);
    expect(smallLimiter.check("img:3.3.3.3", 10, 60_000, 1000).allowed).toBe(false);
    expect(smallLimiter.check("img:4.4.4.4", 10, 60_000, 1000).allowed).toBe(false);
    expect(smallLimiter.check("json:9.9.9.9", 10, 60_000, 1000).allowed).toBe(true);
  });

  it("caches search/* exclusively in edgeCache with 0 KV reads and 0 KV writes", async () => {
    const edgeCache = fakeEdgeCache();
    let kvGets = 0;
    const baseKv = fakeKv();
    const kv: KvLike = {
      async get(key) {
        kvGets += 1;
        return baseKv.get(key);
      },
      put: baseKv.put,
    };
    const pending: Promise<unknown>[] = [];
    let originCalls = 0;

    const r1 = await handleTmdbProxy({
      request: new Request("https://w.example/search/multi?query=dune&language=zh-CN"),
      kv,
      edgeCache,
      waitUntil: (p) => pending.push(p),
      token: "k",
      originFetch: async () => {
        originCalls += 1;
        return new Response('{"results":[{"id":693134}]}', { status: 200 });
      },
    });
    await Promise.all(pending);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Cache")).toBe("MISS");
    expect(kvGets).toBe(0);
    expect(baseKv.puts).toHaveLength(0);
    expect(originCalls).toBe(1);

    const r2 = await handleTmdbProxy({
      request: new Request("https://w.example/search/multi?language=zh-CN&query=dune"),
      kv,
      edgeCache,
      token: "k",
      originFetch: async () => new Response("SHOULD_NOT_CALL", { status: 500 }),
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-Cache")).toBe("EDGE-HIT");
    expect(await r2.json()).toEqual({ results: [{ id: 693134 }] });
    expect(kvGets).toBe(0);
    expect(baseKv.puts).toHaveLength(0);
  });

  it("offloads kv.put to waitUntil without blocking HTTP response return", async () => {
    let releasePut: () => void = () => {};
    let putCompleted = false;
    const slowKv: KvLike = {
      async get() {
        return null;
      },
      async put() {
        await new Promise<void>((resolve) => {
          releasePut = resolve;
        });
        putCompleted = true;
      },
    };
    const pending: Promise<unknown>[] = [];

    const res = await handleTmdbProxy({
      request: new Request("https://w.example/movie/693134"),
      kv: slowKv,
      waitUntil: (p) => pending.push(p),
      token: "k",
      originFetch: async () => new Response('{"id":693134}', { status: 200 }),
    });

    // Response returned BEFORE slow KV write settled!
    expect(res.status).toBe(200);
    expect(putCompleted).toBe(false);
    expect(pending.length).toBeGreaterThan(0);

    releasePut();
    await Promise.all(pending);
    expect(putCompleted).toBe(true);
  });

  it("coalesces concurrent cold misses via Singleflight while keeping per-caller CORS isolated", async () => {
    const kv = fakeKv();
    const singleflight = new Map();
    const pending: Promise<unknown>[] = [];
    let originCalls = 0;

    const originFetch: typeof fetch = async () => {
      originCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response('{"id":157336}', { status: 200 });
    };

    const [rAllowed, rEvil, rPlain] = await Promise.all([
      handleTmdbProxy({
        request: new Request("https://w.example/movie/157336?language=zh-CN", {
          headers: { Origin: "https://mediaryscout.app" },
        }),
        kv,
        singleflight,
        waitUntil: (p) => pending.push(p),
        token: "k",
        originFetch,
      }),
      handleTmdbProxy({
        request: new Request("https://w.example/movie/157336?language=zh-CN", {
          headers: { Origin: "https://attacker.example" },
        }),
        kv,
        singleflight,
        waitUntil: (p) => pending.push(p),
        token: "k",
        originFetch,
      }),
      handleTmdbProxy({
        request: new Request("https://w.example/movie/157336?language=zh-CN"),
        kv,
        singleflight,
        waitUntil: (p) => pending.push(p),
        token: "k",
        originFetch,
      }),
    ]);
    await Promise.all(pending);

    expect(originCalls).toBe(1);
    expect(singleflight.size).toBe(0);
    expect(rAllowed.headers.get("Access-Control-Allow-Origin")).toBe("https://mediaryscout.app");
    expect(rEvil.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(rEvil.headers.get("Vary")).toBe("Origin");
    expect(rPlain.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(rPlain.headers.get("Vary")).toBeNull();
    expect(await rAllowed.json()).toEqual({ id: 157336 });
    expect(await rEvil.json()).toEqual({ id: 157336 });
  });

  it("applies path-aware SWR on movie/* while keeping tv/* synchronous on expiry so patrol never misses episodes", async () => {
    const expiredMovieEnv = JSON.stringify({ v: 1, freshUntil: 1_000, body: '{"id":278,"rev":1}' });
    const movieKv = fakeKv({ "movie/278": expiredMovieEnv });
    const movieEdge = fakeEdgeCache();
    const moviePending: Promise<unknown>[] = [];

    const swrRes = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv: movieKv,
      edgeCache: movieEdge,
      waitUntil: (p) => moviePending.push(p),
      token: "k",
      now: () => 5_000,
      originFetch: async () => new Response('{"id":278,"rev":2}', { status: 200 }),
    });
    expect(swrRes.headers.get("X-Cache")).toBe("SWR");
    expect(await swrRes.json()).toEqual({ id: 278, rev: 1 });

    // Background revalidation updates both KV and edgeCache
    await Promise.all(moviePending);
    const nextMovie = await handleTmdbProxy({
      request: new Request("https://w.example/movie/278"),
      kv: movieKv,
      edgeCache: movieEdge,
      token: "k",
      now: () => 5_100,
      originFetch: async () => new Response("SHOULD_NOT_CALL", { status: 500 }),
    });
    expect(nextMovie.headers.get("X-Cache")).toBe("EDGE-HIT");
    expect(await nextMovie.json()).toEqual({ id: 278, rev: 2 });

    // `tv/*` detail & season MUST revalidate live on expiry (even when waitUntil is provided!)
    const expiredTvEnv = JSON.stringify({ v: 1, freshUntil: 1_000, body: '{"episodes":[1,2,3]}' });
    const tvKv = fakeKv({ "tv/335790/season/1": expiredTvEnv });
    const tvPending: Promise<unknown>[] = [];
    const tvRes = await handleTmdbProxy({
      request: new Request("https://w.example/tv/335790/season/1"),
      kv: tvKv,
      waitUntil: (p) => tvPending.push(p),
      token: "k",
      now: () => 5_000,
      originFetch: async () => new Response('{"episodes":[1,2,3,4]}', { status: 200 }),
    });
    await Promise.all(tvPending);
    expect(tvRes.headers.get("X-Cache")).toBe("MISS");
    expect(await tvRes.json()).toEqual({ episodes: [1, 2, 3, 4] });
  });

  it("allows numeric person detail paths with minimal safe query params and rejects malformed paths/params (B1)", async () => {
    const kv = fakeKv();
    const calls: string[] = [];
    const originFetch: typeof fetch = async (url, init) => {
      calls.push(String(url));
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer authorkey");
      return Response.json({
        id: 901,
        name: "杉田智和",
        biography: "声优简介",
        combined_credits: { cast: [{ id: 500, media_type: "tv", name: "银魂" }], crew: [] },
      });
    };

    const ok = await handleTmdbProxy({
      request: new Request("https://w.example/person/901?language=zh-CN&append_to_response=combined_credits"),
      kv,
      token: "authorkey",
      originFetch,
    });
    expect(ok.status).toBe(200);
    expect(calls[0]).toBe("https://api.themoviedb.org/3/person/901?append_to_response=combined_credits&language=zh-CN");
    const payload = await ok.json() as { biography: string; combined_credits: { cast: unknown[] } };
    expect(payload.biography).toBe("声优简介");
    expect(payload.combined_credits.cast).toHaveLength(1);

    const hit = await handleTmdbProxy({
      request: new Request("https://w.example/person/901?append_to_response=combined_credits&language=zh-CN"),
      kv,
      token: "authorkey",
      originFetch: async () => new Response("SHOULD_NOT_CALL", { status: 500 }),
    });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("X-Cache")).toBe("HIT");

    const bare = await handleTmdbProxy({
      request: new Request("https://w.example/person/901"),
      kv,
      token: "authorkey",
      originFetch,
    });
    expect(bare.status).toBe(200);

    const blockedUrls = [
      "https://w.example/person/abc",
      "https://w.example/person/0",
      "https://w.example/person/01",
      "https://w.example/person/-1",
      "https://w.example/person/901/images",
      "https://w.example/person/901/",
      "https://w.example/person/901/%2e%2e/movie/550",
      "https://w.example/person/901?api_key=evil",
      "https://w.example/person/901?append_to_response=images",
      "https://w.example/person/901?language=zh-CN&language=en-US",
      "https://w.example/person/901?language=../evil",
      "https://w.example/3/person/901",
    ];
    const beforeCalls = calls.length;
    for (const blocked of blockedUrls) {
      const res = await handleTmdbProxy({
        request: new Request(blocked),
        kv,
        token: "authorkey",
        originFetch,
      });
      expect(res.status, blocked).toBe(404);
    }
    expect(calls.length).toBe(beforeCalls);
  });
});
