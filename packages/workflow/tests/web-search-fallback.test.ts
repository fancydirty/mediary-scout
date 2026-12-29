import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WebSearchUnavailableError,
  classifyWebSearchFailure,
  webSearch,
  webSearchDetailed,
} from "../src/web-search.js";
import {
  parseBingRssPayload,
  parseSearxngPayload,
  parseWikipediaSearchPayload,
} from "../src/web-search-fallback.js";

const originalGlobalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalGlobalFetch;
  vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function parallelOkResponse(results: Array<{ url: string; title: string; excerpt?: string }>): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id: 1,
    result: {
      content: [{ type: "text", text: JSON.stringify({ results }) }],
    },
  });
}

function wikiOkResponse(items: Array<{ title: string; snippet: string }>): Response {
  return jsonResponse({
    query: {
      search: items,
    },
  });
}

describe("C1-4 webSearchDetailed & fallback chain", () => {
  it("splits timeout budget accurately: 30s -> 22s primary, 12s -> 8.4s primary, fallback:false -> full budget", async () => {
    vi.useFakeTimers();
    try {
      for (const [timeoutMs, fallback, expected] of [[30_000, true, 22_000], [12_000, true, 8_400], [30_000, false, 30_000]] as const) {
        let primary: AbortSignal | undefined;
        const request = webSearchDetailed("高达00", { timeoutMs, fallback, env: {}, fetch: async (url, init) => {
          if (String(url).includes("wikipedia.org")) return wikiOkResponse([]);
          primary = init!.signal!;
          return new Promise<Response>(() => {}); // Deliberately ignores cancellation.
        } });
        await vi.advanceTimersByTimeAsync(expected - 1);
        expect(primary?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(primary?.aborted).toBe(true);
        expect((await request).attempts[0]).toMatchObject({ vendor: "parallel", failure: "timeout", ms: expected });
      }
    } finally { vi.useRealTimers(); }
  });

  it("Parallel timeout does NOT retry and falls back cleanly to Wikipedia (degraded:true)", async () => {
    const calledUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes("search.parallel.ai")) {
        return await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal;
          const onAbort = () => {
            reject(sig?.reason ?? new DOMException("Timed out", "TimeoutError"));
          };
          if (sig?.aborted) onAbort();
          else sig?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (url.includes("zh.wikipedia.org")) {
        return wikiOkResponse([
          {
            title: "機動戰士GUNDAM 00",
            snippet: "《<span class=\"searchmatch\">机动战士高达00</span>》第一季共25话",
          },
        ]);
      }
      return wikiOkResponse([]);
    });

    const outcome = await webSearchDetailed("机动战士高达00", {
      timeoutMs: 350,
      fetch: fetchMock as unknown as typeof fetch,
      env: {},
    });

    expect(outcome.vendor).toBe("wikipedia");
    expect(outcome.degraded).toBe(true);
    expect(outcome.hits[0]).toEqual({
      title: "機動戰士GUNDAM 00",
      url: `https://zh.wikipedia.org/wiki/${encodeURIComponent("機動戰士GUNDAM 00")}`,
      snippet: "《机动战士高达00》第一季共25话",
    });
    // Parallel was called ONCE (no retry on timeout!)
    expect(calledUrls.filter((u) => u.includes("search.parallel.ai"))).toHaveLength(1);
    expect(outcome.attempts[0]).toMatchObject({ vendor: "parallel", ok: false, failure: "timeout" });
    expect(outcome.attempts[1]).toMatchObject({ vendor: "wikipedia", ok: true });
  });

  it("Parallel fast ECONNRESET retries once and succeeds; when second attempt also fails, degrades to Wikipedia", async () => {
    let n = 0;
    const resetErr = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    const fetchRecover = vi.fn(async () => {
      n += 1;
      if (n === 1) throw resetErr;
      return parallelOkResponse([{ url: "https://ok.example", title: "Hit", excerpt: "ok" }]);
    });

    const okOutcome = await webSearchDetailed("q", {
      timeoutMs: 20_000,
      fetch: fetchRecover as unknown as typeof fetch,
      env: {},
    });
    expect(okOutcome.vendor).toBe("parallel");
    expect(okOutcome.degraded).toBe(false);
    expect(okOutcome.attempts).toHaveLength(2);
    expect(okOutcome.attempts[0]).toMatchObject({ vendor: "parallel", ok: false, failure: "network" });
    expect(okOutcome.attempts[1]).toMatchObject({ vendor: "parallel", ok: true, hits: 1 });

    // Both primary attempts fail -> Wikipedia fallback succeeds
    const fetchDegrade = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("search.parallel.ai")) throw resetErr;
      if (url.includes("zh.wikipedia.org")) {
        return wikiOkResponse([{ title: "高達00", snippet: "动画" }]);
      }
      return wikiOkResponse([]);
    });
    const degOutcome = await webSearchDetailed("q", {
      timeoutMs: 20_000,
      fetch: fetchDegrade as unknown as typeof fetch,
      env: {},
    });
    expect(degOutcome.vendor).toBe("wikipedia");
    expect(degOutcome.degraded).toBe(true);
    expect(degOutcome.attempts.map((a) => `${a.vendor}:${a.ok}`)).toEqual([
      "parallel:false",
      "parallel:false",
      "wikipedia:true",
    ]);
  });

  it("classifies 502 as http_transient (retried once) and 401 as http (no retry, direct fallback)", async () => {
    expect(classifyWebSearchFailure(new Error("502"), 502)).toBe("http_transient");
    expect(classifyWebSearchFailure(new Error("401"), 401)).toBe("http");

    let calls502 = 0;
    const fetch502 = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("search.parallel.ai")) {
        calls502 += 1;
        return new Response("bad gateway", { status: 502 });
      }
      return wikiOkResponse([{ title: "Fallback", snippet: "ok" }]);
    });
    const out502 = await webSearchDetailed("q", {
      timeoutMs: 20_000,
      fetch: fetch502 as unknown as typeof fetch,
      env: {},
    });
    expect(calls502).toBe(2);
    expect(out502.attempts[0]?.failure).toBe("http_transient");
    expect(out502.vendor).toBe("wikipedia");

    let calls401 = 0;
    const fetch401 = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("api.deepseek.com")) {
        calls401 += 1;
        return new Response("unauthorized", { status: 401 });
      }
      return wikiOkResponse([{ title: "WikiHit", snippet: "from wiki" }]);
    });
    const out401 = await webSearchDetailed("q", {
      llmBaseURL: "https://api.deepseek.com/v1",
      llmApiKey: "sk-bad",
      timeoutMs: 20_000,
      fetch: fetch401 as unknown as typeof fetch,
      env: {},
    });
    expect(calls401).toBe(1); // 401 is non-transient -> no retry!
    expect(out401.attempts[0]).toMatchObject({ vendor: "deepseek", ok: false, failure: "http", status: 401 });
    expect(out401.vendor).toBe("wikipedia");
    expect(out401.degraded).toBe(true);
  });

  it("calls SearXNG only when MEDIA_TRACK_SEARXNG_URL is set, and Bing RSS only when MEDIA_TRACK_WEB_SEARCH_BING_RSS=1", async () => {
    const urlsDefault: string[] = [];
    const fetchDefault = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urlsDefault.push(url);
      if (url.includes("search.parallel.ai")) return new Response("err", { status: 500 });
      return wikiOkResponse([]); // 0 hits on wikipedia
    });
    await webSearchDetailed("q", {
      timeoutMs: 15_000,
      fetch: fetchDefault as unknown as typeof fetch,
      env: {},
    });
    expect(urlsDefault.some((u) => u.includes("bing.com"))).toBe(false);
    expect(urlsDefault.some((u) => u.includes("searx"))).toBe(false);

    // With SearXNG + Bing RSS enabled: SearXNG runs first; if empty, Wikipedia; if empty, Bing RSS!
    const urlsAll: string[] = [];
    const fetchAll = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urlsAll.push(url);
      if (url.includes("search.parallel.ai")) return new Response("err", { status: 500 });
      if (url.includes("searx.internal")) return jsonResponse({ results: [] });
      if (url.includes("wikipedia.org")) return wikiOkResponse([]);
      if (url.includes("cn.bing.com/search")) {
        return new Response(
          `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><item><title>高达00 百度百科</title><link>https://baike.baidu.com/item/00</link><description>共两季各25话</description></item></channel></rss>`,
          { status: 200, headers: { "content-type": "application/rss+xml" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const outBing = await webSearchDetailed("机动战士高达00", {
      timeoutMs: 15_000,
      fetch: fetchAll as unknown as typeof fetch,
      env: {
        MEDIA_TRACK_SEARXNG_URL: "http://searx.internal:8080",
        MEDIA_TRACK_WEB_SEARCH_BING_RSS: "1",
      },
    });
    expect(outBing.vendor).toBe("bing_rss");
    expect(outBing.degraded).toBe(true);
    expect(outBing.attempts.map((a) => a.vendor)).toEqual(["parallel", "searxng", "wikipedia", "bing_rss"]);
    expect(outBing.hits).toEqual([
      {
        title: "高达00 百度百科",
        url: "https://baike.baidu.com/item/00",
        snippet: "共两季各25话",
      },
    ]);
  });

  it("parses Wikipedia / Bing RSS / SearXNG cleanly (strips tags, decodes entities once, drops empty items, enforces limit & 2 MiB cap)", async () => {
    const wikiHits = parseWikipediaSearchPayload(
      JSON.stringify({
        query: {
          search: [
            { title: "", snippet: "empty title dropped" },
            {
              title: "A &amp; B",
              snippet: "<span class=\"searchmatch\">咒术回战</span> &quot;怀玉&quot; &amp;lt;tag&amp;gt;",
            },
            { title: "Second", snippet: "ok" },
          ],
        },
      }),
      "zh",
      1,
    );
    expect(wikiHits).toEqual([
      {
        title: "A & B",
        url: `https://zh.wikipedia.org/wiki/${encodeURIComponent("A & B")}`,
        snippet: '咒术回战 "怀玉" &lt;tag&gt;',
      },
    ]);

    const bingHits = parseBingRssPayload(
      `<rss><channel>
        <item><title><![CDATA[<b>高达00</b> &amp; 剧场版]]></title><link>https://a.example/1</link><description><![CDATA[第一季 &quot;25话&quot;]]></description></item>
        <item><title>Missing link</title><link>javascript:alert(1)</link><description>bad</description></item>
        <item><title>Two</title><link>https://a.example/2</link><description>second</description></item>
      </channel></rss>`,
      1,
    );
    expect(bingHits).toEqual([
      { title: "高达00 & 剧场版", url: "https://a.example/1", snippet: '第一季 "25话"' },
    ]);

    const searxHits = parseSearxngPayload(
      JSON.stringify({
        results: [
          { title: "", url: "", content: "" },
          { title: "<em>SearX</em> &#39;Hit&#39;", url: "https://s.example/1", content: "<span>desc</span>" },
          { title: "Extra", url: "https://s.example/2", content: "extra" },
        ],
      }),
      1,
    );
    expect(searxHits).toEqual([
      { title: "SearX 'Hit'", url: "https://s.example/1", snippet: "desc" },
    ]);

    // > 2 MiB response is rejected as parse failure
    const hugeFetch = vi.fn(
      async () =>
        new Response("x", {
          status: 200,
          headers: { "content-length": String(3 * 1024 * 1024), "content-type": "application/json" },
        }),
    );
    const hugeOut = await webSearchDetailed("q", {
      fallback: false,
      fetch: hugeFetch as unknown as typeof fetch,
    });
    expect(hugeOut.attempts[0]).toMatchObject({ vendor: "parallel", ok: false, failure: "parse" });
  });

  it("throws WebSearchUnavailableError carrying primary failure kind and full attempts when ALL vendors fail", async () => {
    const fetchAllFail = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("search.parallel.ai")) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return new Response("wiki down", { status: 503 });
    });

    let caught: unknown;
    try {
      await webSearch("高达00", {
        timeoutMs: 5_000,
        fetch: fetchAllFail as unknown as typeof fetch,
        env: {},
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(WebSearchUnavailableError);
    const unavailable = caught as WebSearchUnavailableError;
    expect(unavailable.name).toBe("WebSearchUnavailableError");
    expect(unavailable.kind).toBe("timeout");
    expect(unavailable.attempts.map((a) => a.vendor)).toEqual(["parallel", "wikipedia"]);
  });

  it("returns [] (does NOT throw) when primary and fallback both succeed with 0 hits", async () => {
    const fetchZero = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("search.parallel.ai")) {
        return parallelOkResponse([]);
      }
      return wikiOkResponse([]);
    });

    const hits = await webSearch("nonexistent_xyz_title", {
      fetch: fetchZero as unknown as typeof fetch,
      env: {},
    });
    expect(hits).toEqual([]);
  });

  it("reads globalThis.fetch dynamically at call time so runtime proxy dispatchers take effect", async () => {
    const proxySpy = vi.fn(async () =>
      parallelOkResponse([{ url: "https://proxied.example", title: "Proxied", excerpt: "via dispatcher" }]),
    );
    globalThis.fetch = proxySpy as unknown as typeof fetch;

    const hits = await webSearch("proxy test");
    expect(proxySpy).toHaveBeenCalledOnce();
    expect(hits).toEqual([
      { title: "Proxied", url: "https://proxied.example", snippet: "via dispatcher" },
    ]);
  });
});
