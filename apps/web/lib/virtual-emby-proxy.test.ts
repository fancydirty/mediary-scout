import { describe, expect, it, vi } from "vitest";
import { DriveDownloadLinkCache } from "@media-track/workflow";
import {
  parseStreamConcurrencyLimit,
  streamProxiedDownload,
  streamProxiedSubtitle,
  UpstreamConcurrencyLimiter,
} from "./virtual-emby-proxy";
import { getVirtualEmbyTmdbImageBaseUrl } from "./workflow-runtime";

describe("streamProxiedDownload (zero-buffering Range proxy)", () => {
  it("passes Range header, preserves 206 Partial Content & Content-Range, and supports HEAD", async () => {
    let capturedHeaders: Record<string, string> = {};
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      capturedHeaders = (init.headers ?? {}) as Record<string, string>;
      return new Response("0123456789", {
        status: 206,
        headers: {
          "Content-Type": "video/x-matroska",
          "Content-Length": "10",
          "Content-Range": "bytes 0-9/1000",
          "Accept-Ranges": "bytes",
        },
      });
    });

    const res = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-9",
      link: {
        url: "https://dl.quark.example/file.mkv",
        headers: { Cookie: "__puus=fresh", Referer: "https://pan.quark.cn/" },
        supportsRedirect: false,
        fileName: "Movie.mkv",
      },
      storageId: "cs_qk",
      fileId: "fid1",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl,
    });

    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 0-9/1000");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(capturedHeaders["Range"]).toBe("bytes=0-9");
    expect(capturedHeaders["Cookie"]).toBe("__puus=fresh");
    expect(await res.text()).toBe("0123456789");

    // HEAD returns headers with null body
    const headRes = await streamProxiedDownload({
      method: "HEAD",
      rangeHeader: null,
      link: {
        url: "https://dl.quark.example/file.mkv",
        headers: {},
        supportsRedirect: false,
      },
      storageId: "cs_qk",
      fileId: "fid1",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl,
    });
    expect(headRes.status).toBe(206);
    expect(headRes.body).toBeNull();
  });

  it("evicts link cache and retries once on upstream 403/412 (expired signed URL / rotated __puus)", async () => {
    const cache = new DriveDownloadLinkCache();
    cache.set("cs_qk\u0000fid1\u0000*", {
      url: "https://dl.quark.example/stale",
      headers: { Cookie: "__puus=stale" },
      supportsRedirect: false,
    });

    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      if (url.endsWith("/stale")) {
        return new Response("Forbidden", { status: 412 });
      }
      return new Response("fresh-bytes", {
        status: 206,
        headers: { "Content-Range": "bytes 0-10/100" },
      });
    });

    const resolveFreshLink = vi.fn(async () => ({
      url: "https://dl.quark.example/fresh",
      headers: { Cookie: "__puus=new" },
      supportsRedirect: false,
    }));

    const res = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-10",
      link: {
        url: "https://dl.quark.example/stale",
        headers: { Cookie: "__puus=stale" },
        supportsRedirect: false,
      },
      storageId: "cs_qk",
      fileId: "fid1",
      resolveFreshLink,
      cache,
      fetchImpl,
    });

    expect(res.status).toBe(206);
    expect(await res.text()).toBe("fresh-bytes");
    expect(resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(urls).toEqual(["https://dl.quark.example/stale", "https://dl.quark.example/fresh"]);
  });

  it("propagates client AbortSignal immediately to upstream fetch", async () => {
    const clientAbort = new AbortController();
    let upstreamAborted = false;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          upstreamAborted = true;
          reject(new Error("aborted"));
        });
      });
    });

    const promise = streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-",
      signal: clientAbort.signal,
      link: { url: "https://dl.quark.example/big.mkv", headers: {}, supportsRedirect: false },
      storageId: "cs_qk",
      fileId: "fid1",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl,
    });

    clientAbort.abort();
    await expect(promise).rejects.toThrow(/aborted/);
    expect(upstreamAborted).toBe(true);
  });

  it("blocks active HTML/SVG responses (XSS isolation) and aborts upstream on downstream stream cancel", async () => {
    // 1. Upstream 500 returning HTML error page -> replaced with plain text + nosniff + sandbox CSP
    const htmlErrRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: null,
      link: { url: "https://dl.quark.example/err.mkv", headers: {}, supportsRedirect: false, fileName: "a.mkv" },
      storageId: "cs_qk",
      fileId: "fid_err",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () =>
        new Response("<script>alert(1)</script>", {
          status: 500,
          headers: { "Content-Type": "text/html" },
        }),
      ),
    });
    expect(htmlErrRes.status).toBe(500);
    expect(htmlErrRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(htmlErrRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlErrRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(await htmlErrRes.text()).not.toContain("<script>");

    // 2. Upstream 200 falsely tagged text/html -> rewritten to safe video MIME + nosniff + sandbox
    const htmlMediaRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: null,
      link: { url: "https://dl.quark.example/vid.mp4", headers: {}, supportsRedirect: false, fileName: "vid.mp4" },
      storageId: "cs_qk",
      fileId: "fid_media",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () =>
        new Response("mp4bytes", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ),
    });
    expect(htmlMediaRes.headers.get("content-type")).toBe("video/mp4");
    expect(htmlMediaRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlMediaRes.headers.get("content-security-policy")).toBe("sandbox");

    // 3. Downstream body.cancel() aborts upstream controller immediately
    let aborted = false;
    const cancelRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-",
      link: { url: "https://dl.quark.example/stream.mkv", headers: {}, supportsRedirect: false },
      storageId: "cs_qk",
      fileId: "fid_cancel",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async (_u: string, init: RequestInit) => {
        init.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array([1, 2, 3]));
          },
        });
        return new Response(stream, {
          status: 206,
          headers: { "Content-Range": "bytes 0-2/3" },
        });
      }),
    });
    await cancelRes.body?.cancel("player seeked");
    expect(aborted).toBe(true);

    // 4. Redirect to internal/private host is blocked by SSRF guard
    await expect(
      streamProxiedDownload({
        method: "GET",
        rangeHeader: null,
        link: { url: "https://dl.quark.example/redir.mkv", headers: {}, supportsRedirect: false },
        storageId: "cs_qk",
        fileId: "fid_ssrf",
        resolveFreshLink: vi.fn(),
        cache: new DriveDownloadLinkCache(),
        fetchImpl: vi.fn(async () =>
          new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:8080/admin" } }),
        ),
      }),
    ).rejects.toThrow(/private\/internal/);

    // 5. Cross-origin redirect strips Cookie/Authorization headers, and 304 is terminal (not treated as redirect error)
    const seenHeaders: Array<Record<string, string>> = [];
    const crossOriginRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-3",
      link: {
        url: "https://origin-a.example/file.mkv",
        headers: { Cookie: "__puus=secret", Authorization: "Bearer tok", "User-Agent": "Quark" },
        supportsRedirect: false,
      },
      storageId: "cs_qk",
      fileId: "fid_xorigin",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async (url: string, init: RequestInit) => {
        seenHeaders.push({ ...((init.headers ?? {}) as Record<string, string>) });
        if (url.startsWith("https://origin-a.example")) {
          return new Response(null, { status: 302, headers: { Location: "https://origin-b.example/cdn.mkv" } });
        }
        return new Response("abcd", { status: 206, headers: { "Content-Range": "bytes 0-3/10" } });
      }),
    });
    expect(crossOriginRes.status).toBe(206);
    expect(seenHeaders[0]?.["Cookie"]).toBe("__puus=secret");
    expect(seenHeaders[1]?.["Cookie"]).toBeUndefined();
    expect(seenHeaders[1]?.["Authorization"]).toBeUndefined();
    expect(seenHeaders[1]?.["User-Agent"]).toBe("Quark");

    const notModifiedRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: null,
      link: { url: "https://dl.quark.example/cached.mkv", headers: {}, supportsRedirect: false },
      storageId: "cs_qk",
      fileId: "fid_304",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response(null, { status: 304 })),
    });
    expect(notModifiedRes.status).toBe(304);
  });

  it("propagates client AbortSignal into resolveFreshLink during 403/412/404 link refresh", async () => {
    const clientAbort = new AbortController();
    let refreshSignalAborted = false;
    let notifyRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      notifyRefreshStarted = resolve;
    });

    const promise = streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-10",
      signal: clientAbort.signal,
      link: { url: "https://dl.quark.example/expired.mkv", headers: {}, supportsRedirect: false },
      storageId: "cs_qk",
      fileId: "fid_refresh_abort",
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response("Forbidden", { status: 403 })),
      resolveFreshLink: (signal) => {
        notifyRefreshStarted();
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              refreshSignalAborted = true;
              reject(new Error("refresh aborted"));
            },
            { once: true },
          );
        });
      },
    });

    await refreshStarted;
    clientAbort.abort(new Error("client closed tab"));
    await expect(promise).rejects.toThrow(/client closed tab|refresh aborted/);
    expect(refreshSignalAborted).toBe(true);
  });

  it("chunks open-ended, large bounded, and no-Range requests into bounded sub-ranges and refreshes expired links mid-stream", async () => {
    const payload = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"; // 36 bytes
    const seenRanges: string[] = [];

    const makeRangeFetch = (opts?: { expireOnSecondChunk?: boolean; changeEtagOnSecondChunk?: boolean }) =>
      vi.fn(async (url: string, init: RequestInit) => {
        const hdrs = (init.headers ?? {}) as Record<string, string>;
        const range = hdrs["Range"] ?? "";
        seenRanges.push(range);
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!match) {
          return new Response(payload, { status: 200 });
        }
        const start = Number(match[1]);
        const end = Math.min(Number(match[2]), payload.length - 1);
        if (opts?.expireOnSecondChunk && start >= 10 && url.endsWith("/stale")) {
          return new Response("Expired", { status: 412 });
        }
        const etag = opts?.changeEtagOnSecondChunk && start >= 10 ? '"v2"' : '"v1"';
        return new Response(payload.slice(start, end + 1), {
          status: 206,
          headers: {
            "Content-Type": "video/x-matroska",
            "Content-Range": `bytes ${start}-${end}/${payload.length}`,
            "Content-Length": String(end - start + 1),
            ETag: etag,
          },
        });
      });

    // 1. Open-ended `Range: bytes=0-` stitched across 4 bounded 10-byte sub-ranges + mid-stream 412 link refresh
    seenRanges.length = 0;
    const resolveFreshLink = vi.fn(async () => ({
      url: "https://dl.quark.example/fresh",
      headers: { Cookie: "__puus=rotated" },
      supportsRedirect: false,
      fileSize: payload.length,
    }));
    const openRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-",
      chunkSizeBytes: 10,
      link: {
        url: "https://dl.quark.example/stale",
        headers: { Cookie: "__puus=old" },
        supportsRedirect: false,
        fileSize: payload.length,
      },
      storageId: "cs_qk",
      fileId: "fid_chunked",
      resolveFreshLink,
      cache: new DriveDownloadLinkCache(),
      fetchImpl: makeRangeFetch({ expireOnSecondChunk: true }),
    });
    expect(openRes.status).toBe(206);
    expect(openRes.headers.get("content-range")).toBe(`bytes 0-${payload.length - 1}/${payload.length}`);
    expect(openRes.headers.get("content-length")).toBe(String(payload.length));
    expect(await openRes.text()).toBe(payload);
    expect(resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(seenRanges).toEqual([
      "bytes=0-9",
      "bytes=10-19", // 412 on stale link
      "bytes=10-19", // retried on fresh link
      "bytes=20-29",
      "bytes=30-35",
    ]);

    // 2. Large bounded `Range: bytes=5-24` returns exact 20 bytes stitched from 2 chunks
    seenRanges.length = 0;
    const boundedRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=5-24",
      chunkSizeBytes: 10,
      link: {
        url: "https://dl.quark.example/fresh",
        headers: {},
        supportsRedirect: false,
        fileSize: payload.length,
      },
      storageId: "cs_qk",
      fileId: "fid_bounded",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: makeRangeFetch(),
    });
    expect(boundedRes.status).toBe(206);
    expect(boundedRes.headers.get("content-range")).toBe(`bytes 5-24/${payload.length}`);
    expect(boundedRes.headers.get("content-length")).toBe("20");
    expect(await boundedRes.text()).toBe(payload.slice(5, 25));
    expect(seenRanges).toEqual(["bytes=5-14", "bytes=15-24"]);

    // 3. No-Range GET on a large file returns 200 OK with full Content-Length (no Content-Range)
    seenRanges.length = 0;
    const fullRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: null,
      chunkSizeBytes: 12,
      link: {
        url: "https://dl.quark.example/fresh",
        headers: {},
        supportsRedirect: false,
        fileSize: payload.length,
      },
      storageId: "cs_qk",
      fileId: "fid_full",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: makeRangeFetch(),
    });
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("content-range")).toBeNull();
    expect(fullRes.headers.get("content-length")).toBe(String(payload.length));
    expect(await fullRes.text()).toBe(payload);
    expect(seenRanges).toEqual(["bytes=0-11", "bytes=12-23", "bytes=24-35"]);

    // 4. ETag change mid-stream errors the stream instead of splicing mismatched bytes
    const mismatchRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-",
      chunkSizeBytes: 10,
      link: {
        url: "https://dl.quark.example/fresh",
        headers: {},
        supportsRedirect: false,
        fileSize: payload.length,
      },
      storageId: "cs_qk",
      fileId: "fid_etag",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: makeRangeFetch({ changeEtagOnSecondChunk: true }),
    });
    await expect(mismatchRes.text()).rejects.toThrow(/ETag mismatch/);

    // 5. Malformed/mismatched 206 Content-Range or 200 on non-zero Range rejects with 502 instead of truncating
    const malformedRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-",
      chunkSizeBytes: 10,
      link: { url: "https://dl.quark.example/bad.mkv", headers: {}, supportsRedirect: false, fileSize: 36 },
      storageId: "cs_qk",
      fileId: "fid_bad_cr",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response("01234", { status: 206, headers: { "Content-Range": "bytes 0-4/36" } })),
    });
    expect(malformedRes.status).toBe(502);

    const ignoredRangeRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=10-",
      chunkSizeBytes: 10,
      link: { url: "https://dl.quark.example/bad.mkv", headers: {}, supportsRedirect: false, fileSize: 36 },
      storageId: "cs_qk",
      fileId: "fid_ignored_range",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response(payload, { status: 200 })),
    });
    expect(ignoredRangeRes.status).toBe(502);
  });
});

describe("getVirtualEmbyTmdbImageBaseUrl", () => {
  it("defaults to tmdb-proxy /img/t/p and respects TMDB_PROXY_BASE_URL / TMDB_IMAGE_BASE_URL overrides", () => {
    expect(getVirtualEmbyTmdbImageBaseUrl({})).toBe("https://tmdb-proxy.mediaryscout.app/img/t/p");
    expect(
      getVirtualEmbyTmdbImageBaseUrl({ TMDB_PROXY_BASE_URL: "https://my-proxy.example.com/" }),
    ).toBe("https://my-proxy.example.com/img/t/p");
    expect(
      getVirtualEmbyTmdbImageBaseUrl({
        TMDB_PROXY_BASE_URL: "https://my-proxy.example.com/",
        TMDB_IMAGE_BASE_URL: "https://image.tmdb.org/t/p/",
      }),
    ).toBe("https://image.tmdb.org/t/p");
  });
});

describe("streamProxiedSubtitle", () => {
  it("delivers subtitle bytes with safe headers, converts UTF-16LE BOM to UTF-8, and self-heals expired links", async () => {
    const assBody = "[Script Info]\nTitle: 莉可丽丝\n";
    // Encode as UTF-16LE with BOM
    const utf16 = new Uint8Array(2 + assBody.length * 2);
    utf16[0] = 0xff;
    utf16[1] = 0xfe;
    for (let i = 0; i < assBody.length; i += 1) {
      const code = assBody.charCodeAt(i);
      utf16[2 + i * 2] = code & 0xff;
      utf16[2 + i * 2 + 1] = code >> 8;
    }

    let attempts = 0;
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      attempts += 1;
      if (url.includes("stale")) {
        return new Response("expired", { status: 403 });
      }
      expect((init.headers as Record<string, string>)["User-Agent"]).toBe("115-desktop");
      return new Response(utf16, {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });
    });
    const resolveFreshLink = vi.fn(async () => ({
      url: "https://cdn.115.example/fresh.ass",
      headers: { "User-Agent": "115-desktop" },
      supportsRedirect: true,
    }));

    const res = await streamProxiedSubtitle({
      method: "GET",
      link: {
        url: "https://cdn.115.example/stale.ass",
        headers: { "User-Agent": "115-desktop" },
        supportsRedirect: true,
      },
      storageId: "s1",
      fileId: "sub_1",
      fileName: "Lycoris.zh-Hans.ass",
      isText: true,
      contentType: "text/x-ssa; charset=utf-8",
      resolveFreshLink,
      cache: new DriveDownloadLinkCache(),
      fetchImpl,
    });

    expect(attempts).toBe(2);
    expect(resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/x-ssa; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(await res.text()).toBe(assBody);
  });

  it("blocks SSRF private targets, strips credentials on cross-origin redirect, rejects HTML pages, and enforces maxBytes", async () => {
    // 1. Private IP redirect rejected
    await expect(
      streamProxiedSubtitle({
        method: "GET",
        link: { url: "https://cdn.example/sub.srt", headers: { Cookie: "secret=1" }, supportsRedirect: false },
        storageId: "s1",
        fileId: "f1",
        fileName: "sub.srt",
        isText: true,
        contentType: "text/plain; charset=utf-8",
        resolveFreshLink: vi.fn(),
        cache: new DriveDownloadLinkCache(),
        fetchImpl: vi.fn(async () => new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/admin" } })),
      }),
    ).rejects.toThrow(/VIRTUAL_EMBY_SUBTITLE/);

    // 2. Cross-origin redirect strips Cookie/Authorization
    const seenHeaders: Record<string, string>[] = [];
    const okRedirect = await streamProxiedSubtitle({
      method: "GET",
      link: {
        url: "https://cdn-a.example/sub.srt",
        headers: { Cookie: "secret=1", Authorization: "Bearer x", "User-Agent": "ua" },
        supportsRedirect: false,
      },
      storageId: "s1",
      fileId: "f2",
      fileName: "sub.srt",
      isText: true,
      contentType: "text/plain; charset=utf-8",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async (url: string, init: RequestInit) => {
        seenHeaders.push({ ...(init.headers as Record<string, string>) });
        if (url.startsWith("https://cdn-a.example")) {
          return new Response(null, { status: 302, headers: { Location: "https://cdn-b.example/sub.srt" } });
        }
        return new Response("1\n00:00:01,000 --> 00:00:02,000\nHi\n", { status: 200 });
      }),
    });
    expect(okRedirect.status).toBe(200);
    expect(seenHeaders[1]?.["Cookie"]).toBeUndefined();
    expect(seenHeaders[1]?.["Authorization"]).toBeUndefined();
    expect(seenHeaders[1]?.["User-Agent"]).toBe("ua");

    // 3. Rejects HTML error page disguised as HTTP 200
    const htmlRes = await streamProxiedSubtitle({
      method: "GET",
      link: { url: "https://cdn.example/sub.srt", headers: {}, supportsRedirect: true },
      storageId: "s1",
      fileId: "f3",
      fileName: "sub.srt",
      isText: true,
      contentType: "text/plain; charset=utf-8",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response("<html>blocked</html>", { status: 200, headers: { "Content-Type": "text/html" } })),
    });
    expect(htmlRes.status).toBe(502);

    // 4. Rejects oversized multi-chunk subtitle stream (no Content-Length) BEFORE returning 200
    const chunkedBig = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("0123456789"));
        c.enqueue(new TextEncoder().encode("abcdefghij"));
        c.close();
      },
    });
    const bigRes = await streamProxiedSubtitle({
      method: "GET",
      link: { url: "https://cdn.example/big.srt", headers: {}, supportsRedirect: true },
      storageId: "s1",
      fileId: "f4",
      fileName: "big.srt",
      isText: true,
      contentType: "text/plain; charset=utf-8",
      maxBytes: 16,
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response(chunkedBig, { status: 200 })),
    });
    expect(bigRes.status).toBe(502);

    // 5. Enforces subtitle Content-Type allowlist even if caller passes an unsafe MIME
    const unsafeMimeRes = await streamProxiedSubtitle({
      method: "GET",
      link: { url: "https://cdn.example/sub.srt", headers: {}, supportsRedirect: true },
      storageId: "s1",
      fileId: "f5",
      fileName: "sub.srt",
      isText: true,
      contentType: "text/html; charset=utf-8",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response("hello", { status: 200 })),
    });
    expect(unsafeMimeRes.status).toBe(200);
    expect(unsafeMimeRes.headers.get("content-type")).toBe("application/octet-stream");

    // 6. Rejects/errors when upstream truncates before declared Content-Length
    const truncatedStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("1\n"));
        c.enqueue(new TextEncoder().encode("short"));
        c.close();
      },
    });
    const truncatedRes = await streamProxiedSubtitle({
      method: "GET",
      link: { url: "https://cdn.example/trunc.srt", headers: {}, supportsRedirect: true },
      storageId: "s1",
      fileId: "f6",
      fileName: "trunc.srt",
      isText: true,
      contentType: "text/plain; charset=utf-8",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response(truncatedStream, { status: 200, headers: { "Content-Length": "100" } })),
    });
    await expect(truncatedRes.text()).rejects.toThrow(/truncated/);

    // 7. Treats gzip Content-Encoding as unknown-length so compressed Content-Length never breaks valid subs
    const gzipRes = await streamProxiedSubtitle({
      method: "GET",
      link: { url: "https://cdn.example/gz.srt", headers: {}, supportsRedirect: true },
      storageId: "s1",
      fileId: "f7",
      fileName: "gz.srt",
      isText: true,
      contentType: "text/plain; charset=utf-8",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(
        async () =>
          new Response("1\n00:00:01,000 --> 00:00:02,000\nDecompressed longer than compressed CL\n", {
            status: 200,
            headers: { "Content-Encoding": "gzip", "Content-Length": "12" },
          }),
      ),
    });
    expect(gzipRes.status).toBe(200);
    expect(await gzipRes.text()).toContain("Decompressed longer");

    // 8. Rejects unexpected non-200 statuses (e.g. 206 / 304) and omits HEAD Content-Length for text subtitles
    const partialRes = await streamProxiedSubtitle({
      method: "GET",
      link: { url: "https://cdn.example/partial.srt", headers: {}, supportsRedirect: true },
      storageId: "s1",
      fileId: "f8",
      fileName: "partial.srt",
      isText: true,
      contentType: "text/plain; charset=utf-8",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response("partial", { status: 206 })),
    });
    expect(partialRes.status).toBe(502);

    const headTextRes = await streamProxiedSubtitle({
      method: "HEAD",
      link: { url: "https://cdn.example/sub.ass", headers: {}, supportsRedirect: true },
      storageId: "s1",
      fileId: "f9",
      fileName: "sub.ass",
      isText: true,
      contentType: "text/x-ssa; charset=utf-8",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response("body", { status: 200, headers: { "Content-Length": "100" } })),
    });
    expect(headTextRes.status).toBe(200);
    expect(headTextRes.headers.get("content-length")).toBeNull();

    // 9. UTF-16LE CJK expansion with known Content-Length exceeding maxBytes rejects with 502 BEFORE returning 200
    const cjkText = "中文测试字幕内容"; // 8 chars -> 18 raw UTF-16LE bytes, 24 UTF-8 bytes
    const cjkUtf16 = new Uint8Array(2 + cjkText.length * 2);
    cjkUtf16[0] = 0xff;
    cjkUtf16[1] = 0xfe;
    for (let i = 0; i < cjkText.length; i += 1) {
      const code = cjkText.charCodeAt(i);
      cjkUtf16[2 + i * 2] = code & 0xff;
      cjkUtf16[2 + i * 2 + 1] = code >> 8;
    }
    const expandedRes = await streamProxiedSubtitle({
      method: "GET",
      link: { url: "https://cdn.example/cjk.ass", headers: {}, supportsRedirect: true },
      storageId: "s1",
      fileId: "f10",
      fileName: "cjk.ass",
      isText: true,
      contentType: "text/x-ssa; charset=utf-8",
      maxBytes: 20, // raw 18 <= 20, but transcoded UTF-8 24 > 20!
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(
        async () =>
          new Response(cjkUtf16, {
            status: 200,
            headers: { "Content-Length": String(cjkUtf16.byteLength) },
          }),
      ),
    });
    expect(expandedRes.status).toBe(502);
  });

  it("aborts chunked stream immediately without returning 206 when already aborted, and errors reader without hanging on mid-stream abort", async () => {
    const chunkSize = 16 * 1024 * 1024;
    const preAborted = new AbortController();
    let upstreamCancelled = false;
    const preAbortFetch = vi.fn(async () => {
      preAborted.abort(new DOMException("cancelled before header return", "AbortError"));
      return new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            upstreamCancelled = true;
          },
        }),
        {
          status: 206,
          headers: {
            "Content-Type": "video/x-matroska",
            "Content-Range": `bytes 0-${chunkSize - 1}/${chunkSize * 2}`,
            "Content-Length": String(chunkSize),
          },
        },
      );
    });

    await expect(
      streamProxiedDownload({
        method: "GET",
        rangeHeader: `bytes=0-${chunkSize * 2 - 1}`,
        signal: preAborted.signal,
        link: { url: "https://dl.example/video.mkv", headers: {}, supportsRedirect: false },
        storageId: "cs_1",
        fileId: "fid_pre",
        resolveFreshLink: vi.fn(),
        cache: new DriveDownloadLinkCache(),
        fetchImpl: preAbortFetch,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(upstreamCancelled).toBe(true);

    const midAbort = new AbortController();
    const midAbortFetch = vi.fn(async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<void>(() => undefined);
          },
        }),
        {
          status: 206,
          headers: {
            "Content-Type": "video/x-matroska",
            "Content-Range": `bytes 0-${chunkSize - 1}/${chunkSize * 2}`,
            "Content-Length": String(chunkSize),
          },
        },
      ),
    );
    const res = await streamProxiedDownload({
      method: "GET",
      rangeHeader: `bytes=0-${chunkSize * 2 - 1}`,
      signal: midAbort.signal,
      link: { url: "https://dl.example/video2.mkv", headers: {}, supportsRedirect: false },
      storageId: "cs_1",
      fileId: "fid_mid",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: midAbortFetch,
    });
    expect(res.status).toBe(206);
    const reader = res.body!.getReader();
    const readPromise = reader.read();
    midAbort.abort(new DOMException("cut off", "AbortError"));
    await expect(readPromise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("allows streamProxiedSubtitle callers to override Cache-Control to private, no-store", async () => {
    const res = await streamProxiedSubtitle({
      method: "GET",
      link: { url: "https://cdn.example/no-store.srt", headers: {}, supportsRedirect: true },
      storageId: "s1",
      fileId: "f_nostore",
      fileName: "sub.srt",
      isText: true,
      contentType: "text/plain; charset=utf-8",
      cacheControl: "private, no-store",
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response("1\n00:00:00,000 --> 00:00:01,000\nHi\n", { status: 200 })),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("enforces R6.06 c=2/c=1 concurrency budget strictly across full response body lifetime and duplicate/missing params", async () => {
    expect(parseStreamConcurrencyLimit("https://cdn.115cdn.net/f?c=2")).toBe(2);
    expect(parseStreamConcurrencyLimit("https://cdn.115cdn.net/f?c=3&c=1&c=2")).toBe(1);
    expect(parseStreamConcurrencyLimit("https://cdn.115cdn.net/f", { provider: "pan115" })).toBe(2);
    expect(parseStreamConcurrencyLimit("https://cdn.example/f", { userAgentBound: true })).toBe(2);
    expect(parseStreamConcurrencyLimit("https://cdn.example/f")).toBeNull();

    const limiter = new UpstreamConcurrencyLimiter();
    let active = 0;
    let peak = 0;
    const controllers: Array<ReadableStreamDefaultController<Uint8Array>> = [];
    const fetchImpl = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controllers.push(c);
          c.enqueue(new Uint8Array([1]));
        },
      });
      return new Response(body, { status: 206, headers: { "content-range": "bytes 0-1/10", "content-length": "2" } });
    });

    const link = { url: "https://cdn.115cdn.net/video.mkv?c=2", headers: {}, supportsRedirect: true, userAgentBound: true };
    const startReq = () =>
      streamProxiedDownload({
        method: "GET",
        rangeHeader: "bytes=0-1",
        link,
        storageId: "cs_115",
        provider: "pan115",
        fileId: "fid_115",
        limiter,
        resolveFreshLink: vi.fn(),
        cache: new DriveDownloadLinkCache(),
        fetchImpl,
      });

    const p1 = startReq();
    const p2 = startReq();
    const p3 = startReq();
    const r1 = await p1;
    const r2 = await p2;
    await new Promise(r => setTimeout(r, 20));
    // Headers arrived for r1 and r2, bodies still open -> r3 MUST still wait (active === 2, peak === 2).
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(active).toBe(2);
    expect(peak).toBe(2);
    expect(limiter.activeCount("cs_115::fid_115")).toBe(2);

    // Closing r1's body releases 1 slot and lets r3 start.
    const rd1 = r1.body!.getReader();
    await rd1.read();
    active -= 1;
    controllers[0]!.close();
    await rd1.read();
    const r3 = await p3;
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(peak).toBe(2);

    // Cancel r2 and close r3 -> zero leaked slots.
    active -= 1;
    await r2.body!.cancel();
    const rd3 = r3.body!.getReader();
    await rd3.read();
    active -= 1;
    controllers[2]!.close();
    await rd3.read();
    expect(limiter.activeCount("cs_115::fid_115")).toBe(0);
    expect(peak).toBe(2);
    expect(active).toBe(0);

    // Tightening c=1 drains existing active=2 down to 0 before starting new request above 1.
    const tightFetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(c) { controllers.push(c); },
    }), { status: 206, headers: { "content-range": "bytes 0-1/10", "content-length": "2" } }));
    const tightKey = "cs_115::tight";
    const s1 = await limiter.acquire(tightKey, 2);
    const s2 = await limiter.acquire(tightKey, 2);
    let s3Acquired = false;
    const s3Promise = limiter.acquire(tightKey, 1).then(rel => { s3Acquired = true; return rel; });
    await new Promise(r => setTimeout(r, 10));
    expect(s3Acquired).toBe(false);
    s1();
    await new Promise(r => setTimeout(r, 10));
    // Still active=1 which equals new limit=1, so s3 must wait until active < 1!
    expect(s3Acquired).toBe(false);
    s2();
    const s3 = await s3Promise;
    expect(s3Acquired).toBe(true);
    s3();
    expect(limiter.activeCount(tightKey)).toBe(0);
    expect(tightFetch).not.toHaveBeenCalled();

    // 1) Aborted c=1 waiter does NOT permanently throttle subsequent c=2 waiters.
    const wKey = "cs_115::waiter_abort";
    const h1 = await limiter.acquire(wKey, 2);
    const ac1 = new AbortController();
    const w1 = limiter.acquire(wKey, 1, ac1.signal);
    const w2 = limiter.acquire(wKey, 2);
    await new Promise(r => setTimeout(r, 10));
    expect(limiter.activeCount(wKey)).toBe(1);
    ac1.abort(new Error("timed out"));
    await expect(w1).rejects.toThrow("timed out");
    const h2 = await w2;
    expect(limiter.activeCount(wKey)).toBe(2);
    h1();
    h2();
    expect(limiter.activeCount(wKey)).toBe(0);

    // 2) Parent AbortSignal holds held c=1 slot until the upstream body's cancel() settles, then releases cleanly.
    const bpAc = new AbortController();
    let releaseBpCancel!: () => void;
    const bpCancelGate = new Promise<void>((resolve) => { releaseBpCancel = resolve; });
    let bpCancelStarted = false;
    const bpRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-1",
      signal: bpAc.signal,
      link: { url: "https://cdn.115cdn.net/bp.mkv?c=1", headers: {}, supportsRedirect: true },
      storageId: "cs_115",
      provider: "pan115",
      fileId: "fid_bp",
      limiter,
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new Uint8Array([1, 2])); },
        cancel() {
          bpCancelStarted = true;
          return bpCancelGate;
        },
      }), { status: 206, headers: { "content-range": "bytes 0-1/10", "content-length": "2" } })),
    });
    expect(limiter.activeCount("cs_115::fid_bp")).toBe(1);
    bpAc.abort(new Error("client gone"));
    expect(bpCancelStarted).toBe(true);
    // Slot must remain held while upstream cancel() has not yet settled.
    expect(limiter.activeCount("cs_115::fid_bp")).toBe(1);
    releaseBpCancel();
    await vi.waitFor(() => expect(limiter.activeCount("cs_115::fid_bp")).toBe(0));
    expect(bpRes.status).toBe(206);

    // 2b) B5: c=02&c=4 parses to 2, and under c=2 a 3rd upstream request never fires while an aborted body is still closing.
    expect(parseStreamConcurrencyLimit("https://cdn.115cdn.net/v.mkv?c=02&c=4")).toBe(2);
    expect(parseStreamConcurrencyLimit("https://cdn.115cdn.net/v.mkv?c=0&c=03")).toBe(3);
    expect(parseStreamConcurrencyLimit("https://cdn.example.org/v.mkv?c=99999999999999999999")).toBeNull();

    const c2Limiter = new UpstreamConcurrencyLimiter();
    let unclosedBodies = 0;
    let peakUnclosedBodies = 0;
    let fetchCalls = 0;
    const cancelGates: Array<() => void> = [];
    const openStream = (ac: AbortController) =>
      streamProxiedDownload({
        method: "GET",
        rangeHeader: "bytes=0-1",
        signal: ac.signal,
        link: { url: "https://cdn.115cdn.net/cap.mkv?c=02&c=4", headers: {}, supportsRedirect: true },
        storageId: "cs_115",
        provider: "pan115",
        fileId: "fid_c2",
        limiter: c2Limiter,
        resolveFreshLink: vi.fn(),
        cache: new DriveDownloadLinkCache(),
        fetchImpl: vi.fn(async () => {
          fetchCalls += 1;
          unclosedBodies += 1;
          peakUnclosedBodies = Math.max(peakUnclosedBodies, unclosedBodies);
          let finishCancel!: () => void;
          const gate = new Promise<void>((resolve) => { finishCancel = resolve; });
          cancelGates.push(() => {
            unclosedBodies -= 1;
            finishCancel();
          });
          return new Response(new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(new Uint8Array([1, 2])); },
            cancel() { return gate; },
          }), { status: 206, headers: { "content-range": "bytes 0-1/10", "content-length": "2" } });
        }),
      });
    const c2a = new AbortController();
    const c2b = new AbortController();
    const c2c = new AbortController();
    await openStream(c2a);
    await openStream(c2b);
    const thirdPromise = openStream(c2c);
    // Abort stream 1, keep its upstream cancel() blocked — stream 3 MUST stay queued (peak <= 2).
    c2a.abort(new Error("abort 1"));
    await new Promise((r) => setTimeout(r, 25));
    expect(fetchCalls).toBe(2);
    expect(peakUnclosedBodies).toBe(2);
    expect(c2Limiter.activeCount("cs_115::fid_c2")).toBe(2);
    // Now settle stream 1's close -> stream 3 is allowed to start!
    cancelGates[0]!();
    const c2cRes = await thirdPromise;
    expect(fetchCalls).toBe(3);
    expect(peakUnclosedBodies).toBe(2);
    expect(c2cRes.status).toBe(206);
    c2b.abort(new Error("done b"));
    c2c.abort(new Error("done c"));
    cancelGates[1]!();
    cancelGates[2]!();
    await vi.waitFor(() => expect(c2Limiter.activeCount("cs_115::fid_c2")).toBe(0));

    // 3) Redirect from c=2 to stricter c=1 releases old slot first (no self-deadlock) and enforces c=1.
    const rdLimiter = new UpstreamConcurrencyLimiter();
    let rdHops = 0;
    const rdRes = await streamProxiedDownload({
      method: "GET",
      rangeHeader: "bytes=0-1",
      link: { url: "https://cdn.115cdn.net/start.mkv?c=2", headers: {}, supportsRedirect: true },
      storageId: "cs_115",
      provider: "pan115",
      fileId: "fid_redir",
      limiter: rdLimiter,
      resolveFreshLink: vi.fn(),
      cache: new DriveDownloadLinkCache(),
      fetchImpl: vi.fn(async (url: string) => {
        rdHops += 1;
        if (String(url).includes("start.mkv")) {
          return new Response(null, { status: 302, headers: { location: "https://cdn.115cdn.net/final.mkv?c=1" } });
        }
        return new Response(new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(new Uint8Array([1, 2])); c.close(); },
        }), { status: 206, headers: { "content-range": "bytes 0-1/10", "content-length": "2" } });
      }),
    });
    expect(rdHops).toBe(2);
    expect(rdRes.status).toBe(206);
    await rdRes.arrayBuffer();
    expect(rdLimiter.activeCount("cs_115::fid_redir")).toBe(0);
  });
});
