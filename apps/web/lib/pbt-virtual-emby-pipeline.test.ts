import { createServer } from "node:http";
import dns from "node:dns";
import net from "node:net";
import { Agent } from "undici";
import { managedSession } from "./sync/v2-access";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDriveDownloadCacheKey, DriveDownloadLinkCache, type ConnectedStorage, type WorkflowRepository } from "@media-track/workflow";
import * as runtime from "./workflow-runtime";
import { resolveCachedDriveDownloadLink, streamProxiedDownload, UpstreamConcurrencyLimiter, type ProxyFetchFn } from "./virtual-emby-proxy";

const MiB = 1024 * 1024;
const key = "drive::film";
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function range(init: RequestInit) {
  const match = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get("range")!)!;
  return [Number(match[1]), Number(match[2])] as const;
}

function partial(start: number, end: number, total: number, body: BodyInit, etag = '"v1"') {
  return new Response(body, {
    status: 206,
    headers: { "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": String(end - start + 1), etag },
  });
}

function request(fetchImpl: ProxyFetchFn, provider = "quark", query = "") {
  return {
    method: "GET", rangeHeader: "bytes=0-", storageId: "drive", fileId: "film", provider, chunkSizeBytes: 4,
    link: { url: `https://cdn.example/movie${query}`, headers: {}, supportsRedirect: false },
    cache: new DriveDownloadLinkCache(), limiter: new UpstreamConcurrencyLimiter(), fetchImpl, resolveFreshLink: vi.fn(),
  };
}

describe("desktop revocable Range pipeline", () => {
  beforeEach(() => { vi.stubEnv("MEDIA_TRACK_DESKTOP", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it("reuses only a live online ticket for 15 seconds and rechecks local access on every range", async () => {
    vi.useFakeTimers();
    const cache = new DriveDownloadLinkCache();
    const storage = { id: "drive", provider: "pan115" } as ConnectedStorage;
    cache.set(buildDriveDownloadCacheKey({ storageId: storage.id, provider: storage.provider, fileId: "film" }),
      { url: "https://cdn.example/movie", headers: {}, supportsRedirect: false });
    const ac = new AbortController();
    const permit = vi.fn(async () => {});
    let locked = false;
    const service = { signal: ac.signal, attached: true, playbackRevision: 1 as number | null, playbackPermit: permit,
      decision: async () => ({ access: locked ? { view: "locked", cause: "expired" } : { view: "cinema" } }) };
    const repository = { [managedSession]: service } as unknown as WorkflowRepository;
    const resolve = (permitScopeKey?: string) => resolveCachedDriveDownloadLink({
      storage, fileId: "film", cache, repository, ...(permitScopeKey ? { permitScopeKey } : {}),
    });
    for (let i = 0; i < 10; i++) await resolve("ticket");
    expect(permit.mock.calls).toEqual([[true]]);
    vi.advanceTimersByTime(14_999);
    await resolve("ticket");
    expect(permit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await Promise.all([resolve("ticket"), resolve("ticket")]);
    expect(permit).toHaveBeenCalledTimes(2);
    await resolve("new");
    await Promise.all([resolve(), resolve()]);
    await resolve();
    expect(permit).toHaveBeenCalledTimes(5);
    service.playbackRevision = 2;
    await resolve("new");
    expect(permit).toHaveBeenCalledTimes(6);
    service.playbackRevision = null;
    await resolve("new");
    await resolve("new");
    expect(permit).toHaveBeenCalledTimes(8);
    service.playbackRevision = 3;
    await resolve("new");
    locked = true;
    await expect(resolve("new")).rejects.toThrow();
    locked = false;
    ac.abort();
    await expect(resolve("new")).rejects.toThrow();
    service.signal = new AbortController().signal;
    permit.mockRejectedValueOnce(new Error("revoked"));
    await expect(resolve("new")).rejects.toThrow("revoked");
    await resolve("new");
    expect(permit).toHaveBeenCalledTimes(11);
    let release!: () => void;
    permit.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const first = resolve("waiting");
    vi.advanceTimersByTime(16_000);
    const second = resolve("waiting");
    release();
    await Promise.all([first, second]);
    await resolve("waiting");
    expect(permit).toHaveBeenCalledTimes(12);
  });

  it.each(["complete", "revoke", "renew", "truncate"])("reuses real HTTP sockets only within a guarded stream until %s", async mode => {
    const sockets = new Set<net.Socket>();
    const requests: net.Socket[] = [];
    const other: net.Socket[] = [];
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/other")) {
        other.push(req.socket);
        const [a, b] = range({ headers: { Range: req.headers.range! } });
        return res.writeHead(206, { "Content-Range": `bytes ${a}-${b}/12`, "Content-Length": 4 }).end("efgh");
      }
      requests.push(req.socket);
      if (mode === "truncate" && req.url?.startsWith("/movie")) return res.writeHead(302, { location: "/edge?c=1" }).end();
      if (mode === "renew" && requests.length === 3) return res.writeHead(403).end();
      const [a, b] = range({ headers: { Range: req.headers.range! } });
      res.writeHead(206, { "Content-Range": `bytes ${a}-${b}/40`, "Content-Length": 4 });
      if (mode === "truncate" && a === 4) res.write("ab", () => setImmediate(() => req.socket.destroy()));
      else if (mode === "revoke" && a === 16) res.write("a");
      else res.end("abcd");
    });
    server.on("connection", socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as net.AddressInfo;
    const ac = new AbortController();
    const destroy = vi.spyOn(Agent.prototype, "destroy");
    const connect = net.connect;
    // Only the test transport routes the synthetic CDN to a loopback listener.
    vi.spyOn(net, "connect").mockImplementation(((options: net.TcpNetConnectOpts) => {
      if (options.host !== "cdn.example" || !options.lookup) throw new Error("unguarded connection");
      return connect({ host: "127.0.0.1", port: address.port });
    }) as typeof net.connect);
    const { fetchImpl, ...input } = request(vi.fn(), "pan115", "?c=1");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "http://cdn.example/fresh?c=1" });
    try {
      const response = await streamProxiedDownload({ ...input, signal: ac.signal,
        link: { ...input.link, url: "http://cdn.example/movie?c=1" } });
      if (mode === "truncate") {
        await expect(response.text()).rejects.toThrow();
        expect(requests).toHaveLength(3);
        expect(input.resolveFreshLink).not.toHaveBeenCalled();
      } else if (mode === "revoke") {
        const reader = response.body!.getReader();
        let received = 0;
        while (received < 17) {
          const { value, done } = await reader.read();
          expect(done).toBe(false);
          received += value!.length;
        }
        expect(received).toBe(17);
        expect(requests).toHaveLength(5);
        const sibling = await streamProxiedDownload({ ...input, fileId: "other",
          link: { ...input.link, url: "http://cdn.example/other?c=1" } });
        ac.abort(new Error("revoked"));
        await expect(reader.read()).rejects.toThrow("revoked");
        expect(await sibling.text()).toBe("efgh".repeat(3));
        expect(new Set(other).size).toBe(1);
        expect(requests).not.toContain(other[0]);
        expect(input.limiter.activeCount("drive::other")).toBe(0);
      } else expect(await response.text()).toBe("abcd".repeat(10));
      if (mode !== "truncate") expect(new Set(requests.slice(0, 3)).size).toBe(1);
      if (mode === "renew") expect(requests[3]).not.toBe(requests[2]);
      expect(destroy).toHaveBeenCalled();
      await vi.waitFor(() => expect(sockets.size).toBe(0));
      expect(input.limiter.activeCount(key)).toBe(0);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      ac.abort();
      server.closeAllConnections();
      server.close();
    }
  });

  it("releases both 115 slots on native body close even if Web cancellation never settles, ten times", async () => {
    const sockets = new Set<net.Socket>();
    let peak = 0;
    const server = createServer((req, res) => {
      const [a, b] = range({ headers: { Range: req.headers.range! } });
      sockets.add(req.socket);
      peak = Math.max(peak, sockets.size);
      req.socket.once("close", () => sockets.delete(req.socket));
      res.writeHead(206, { "Content-Range": `bytes ${a}-${b}/80`, "Content-Length": 4 });
      res.write("a");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as net.AddressInfo;
    const connect = net.connect;
    vi.spyOn(net, "connect").mockImplementation(((options: net.TcpNetConnectOpts) => {
      if (options.host !== "cdn.example" || !options.lookup) throw new Error("unguarded connection");
      return connect({ host: "127.0.0.1", port: address.port });
    }) as typeof net.connect);
    const { fetchImpl, ...input } = request(vi.fn(), "pan115", "?c=2");
    const cancel = vi.spyOn(ReadableStreamDefaultReader.prototype, "cancel").mockImplementation(() => new Promise(() => {}));
    try {
      for (let i = 0; i < 10; i++) {
        const ac = new AbortController();
        const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-", signal: ac.signal,
          link: { ...input.link, url: "http://cdn.example/movie?c=2" } });
        expect((await response.body!.getReader().read()).value?.length).toBe(1);
        await vi.waitFor(() => expect(sockets.size).toBe(2), { interval: 5 });
        ac.abort();
        await vi.waitFor(() => {
          expect(sockets.size).toBe(0);
          expect(input.limiter.activeCount(key)).toBe(0);
        }, { interval: 5, timeout: 400 });
      }
      expect(peak).toBe(2);
      expect(cancel).toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("serves exact head, cue and seek ranges on a 500 GiB movie without scanning to the offset", async () => {
    const total = 500 * 1024 * MiB;
    const starts: number[] = [];
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      starts.push(a);
      const end = Math.min(b, total - 1);
      return partial(a, end, total, new Uint8Array(end - a + 1).fill(a % 251));
    }, "pan115", "?c=2");
    for (const start of [0, total - 1_091_296, 321 * 1024 * MiB + 37, total - 3]) {
      const end = Math.min(total - 1, start + 65535);
      const res = await streamProxiedDownload({ ...input, chunkSizeBytes: 16 * MiB,
        rangeHeader: `bytes=${start}-${end}` });
      expect(res.headers.get("content-range")).toBe(`bytes ${start}-${end}/${total}`);
      const data = new Uint8Array(await res.arrayBuffer());
      expect(data.length).toBe(end - start + 1);
      expect(data.every(value => value === start % 251)).toBe(true);
      expect(input.limiter.activeCount(key)).toBe(0);
    }
    expect(starts).toEqual([0, total - 1_091_296, 321 * 1024 * MiB + 37, total - 3]);
  });

  it("keeps a guarded ticket pool across Range requests and closes the idle socket on revocation", async () => {
    let redirects = 0;
    const requests: net.Socket[] = [];
    const server = createServer((req, res) => {
      requests.push(req.socket);
      if (req.url === "/movie?c=2") {
        redirects++;
        res.writeHead(302, { location: "/file?c=1" }).end();
        return;
      }
      const [a, b] = range({ headers: { Range: req.headers.range! } });
      res.writeHead(206, { "Content-Range": `bytes ${a}-${b}/40`, "Content-Length": 4, etag: '"v1"' }).end("abcd");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as net.AddressInfo;
    const connect = net.connect;
    vi.spyOn(net, "connect").mockImplementation(((options: net.TcpNetConnectOpts) => {
      if (options.host !== "cdn.example" || !options.lookup) throw new Error("unguarded connection");
      return connect({ host: "127.0.0.1", port: address.port });
    }) as typeof net.connect);
    const { fetchImpl, ...input } = request(vi.fn(), "pan115");
    const authority = new AbortController();
    const open = (rangeHeader: string) => streamProxiedDownload({ ...input, rangeHeader, authority: authority.signal,
      ticket: "same", link: { ...input.link, url: "http://cdn.example/movie?c=2" } });
    try {
      expect(await (await open("bytes=0-3")).text()).toBe("abcd");
      expect(await (await open("bytes=8-11")).text()).toBe("abcd");
      expect(redirects).toBe(1);
      expect(requests).toHaveLength(3);
      expect(requests.slice(0, 2)).toContain(requests[2]);
      expect(requests[2]!.destroyed).toBe(false);
      authority.abort();
      await vi.waitFor(() => expect(requests[2]!.destroyed).toBe(true), { interval: 5, timeout: 400 });
      await expect(open("bytes=4-7")).rejects.toThrow();
      expect(input.limiter.activeCount(key)).toBe(0);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      authority.abort();
      server.closeAllConnections();
      server.close();
    }
  });

  it("streams 200+ Mbps near 500 GiB without draining a one-second buffer or exceeding the bounded window", async () => {
    const total = 500 * 1024 * MiB;
    const start = total - 128 * MiB;
    const payload = new Uint8Array(256 * 1024);
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      expect(a).toBeGreaterThanOrEqual(start);
      expect(b).toBeLessThan(total);
      let left = b - a + 1;
      return partial(a, b, total, new ReadableStream({
        pull(controller) {
          if (left === 0) return controller.close();
          controller.enqueue(payload);
          left -= payload.byteLength;
        },
      }));
    }, "pan115", "?c=2");
    const authority = new AbortController();
    const reserve = input.limiter.reserveTail.bind(input.limiter);
    let allocated = 0, peak = 0;
    vi.spyOn(input.limiter, "reserveTail").mockImplementation(bytes => {
      const release = reserve(bytes);
      if (!release) return;
      allocated += bytes;
      peak = Math.max(peak, allocated);
      return () => { allocated -= bytes; release(); };
    });
    try {
      const res = await streamProxiedDownload({ ...input, ticket: "large", authority: authority.signal,
        chunkSizeBytes: 16 * MiB, rangeHeader: `bytes=${start}-` });
      expect(res.headers.get("content-range")).toBe(`bytes ${start}-${total - 1}/${total}`);
      const reader = res.body!.getReader();
      const started = performance.now();
      let bytes = 0, playAt = 0, underruns = 0;
      const perSecond = 28 * MiB;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const now = performance.now();
        if (playAt && (now - playAt) * perSecond > 1000 * bytes) underruns++;
        bytes += value.length;
        if (!playAt && bytes >= perSecond) playAt = now;
      }
      expect(bytes).toBe(total - start);
      expect(bytes * 1000 / (performance.now() - started)).toBeGreaterThan(perSecond);
      expect(underruns).toBe(0);
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(48 * MiB);
      expect(allocated).toBe(0);
      expect(input.limiter.activeCount(key)).toBe(0);
    } finally { authority.abort(); }
  });

  it("revalidates a strong ETag after each online permit and discards cached bytes on revision or revocation", async () => {
    const total = 500 * 1024 * MiB;
    const authority = new AbortController();
    const permit = vi.fn(async () => {});
    const revision = new AbortController();
    const svc = { attached: true, signal: authority.signal, playbackCacheSignal: revision.signal, playbackRevision: 1,
      playbackPermit: permit, decision: async () => ({ access: { view: "cinema" } }) };
    const repository = { [managedSession]: svc } as unknown as WorkflowRepository;
    const storage = { id: "drive", provider: "pan115" } as ConnectedStorage;
    const starts: number[] = [];
    let tag = '"v1"';
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      starts.push(a);
      const end = Math.min(b, total - 1);
      return partial(a, end, total, new Uint8Array(end - a + 1).fill(tag === '"v1"' ? 1 : 2), tag);
    }, "pan115", "?c=2");
    input.cache.set(buildDriveDownloadCacheKey({ storageId: storage.id, provider: storage.provider, fileId: "film" }),
      { ...input.link, fileName: "movie.mkv", fileSize: total });
    const open = async (ticket: string, prepare: boolean) => {
      const link = await resolveCachedDriveDownloadLink({ storage, fileId: input.fileId, cache: input.cache,
        repository, permitScopeKey: ticket });
      return streamProxiedDownload({ ...input, link, ticket, prepare, authority: authority.signal,
        signal: authority.signal, chunkSizeBytes: 16 * MiB, rangeHeader: `bytes=${total - 1024}-` });
    };
    try {
      await open("one", true);
      expect(starts).toEqual([0, total - 2 * MiB]);
      await open("two", true);
      expect(new Uint8Array(await (await open("two", false)).arrayBuffer())[0]).toBe(1);
      expect(starts).toEqual([0, total - 2 * MiB, 0]);
      expect(permit).toHaveBeenCalledTimes(2);
      tag = '"v2"';
      await open("three", true);
      expect(new Uint8Array(await (await open("three", false)).arrayBuffer())[0]).toBe(2);
      expect(starts.slice(-2)).toEqual([0, total - 1024]);
      await open("four", true);
      revision.abort();
      svc.playbackCacheSignal = new AbortController().signal;
      svc.playbackRevision++;
      await open("five", true);
      expect(starts.slice(-2)).toEqual([0, total - 2 * MiB]);
      authority.abort();
      await expect(open("five", false)).rejects.toThrow();
      expect(input.limiter.activeCount(key)).toBe(0);
    } finally { authority.abort(); }
  });

  it("falls back from a range-bound terminal URL on a new ticket pool request", async () => {
    const authority = new AbortController();
    const input = request(async (url, init) => {
      const [start] = range(init);
      if (url.includes("cdn.example")) {
        return new Response(null, { status: 302, headers: { location: "https://edge.example/" + start } });
      }
      const offset = Number(new URL(url).pathname.slice(1));
      return partial(offset, offset + 3, 16, offset ? "efgh" : "abcd");
    }, "pan115");
    const open = (rangeHeader: string) => streamProxiedDownload({ ...input, ticket: "range", authority: authority.signal, rangeHeader });
    try {
      expect(await (await open("bytes=0-3")).text()).toBe("abcd");
      expect(await (await open("bytes=4-7")).text()).toBe("efgh");
      expect(input.limiter.activeCount(key)).toBe(0);
    } finally { authority.abort(); }
  });

  it("aborts a cached probe join immediately without cancelling its producer or accepting a weak ETag", async () => {
    const total = 500 * 1024 * MiB;
    const authority = new AbortController();
    const repo = { [managedSession]: { attached: true, signal: authority.signal, playbackCacheSignal: authority.signal,
      playbackRevision: 1, playbackPermit: async () => {}, decision: async () => ({ access: { view: "cinema" } }) } } as unknown as WorkflowRepository;
    const storage = { id: "drive", provider: "pan115" } as ConnectedStorage;
    const starts: number[] = [];
    let resume!: () => void;
    const block = new Promise<void>(resolve => { resume = resolve; });
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      starts.push(a);
      if (a === 0) await block;
      const end = Math.min(b, total - 1);
      return partial(a, end, total, new Uint8Array(end - a + 1), a === 0 ? 'W/"v1"' : '"v1"');
    }, "pan115", "?c=2");
    input.cache.set(buildDriveDownloadCacheKey({ storageId: storage.id, provider: storage.provider, fileId: "film" }),
      { ...input.link, fileName: "movie.mkv", fileSize: total });
    const link = await resolveCachedDriveDownloadLink({ storage, fileId: "film", cache: input.cache, repository: repo,
      permitScopeKey: "waiting" });
    const live = { ...input, link, ticket: "waiting", authority: authority.signal, chunkSizeBytes: 16 * MiB };
    const prepare = streamProxiedDownload({ ...live, prepare: true, signal: authority.signal });
    try {
      await tick();
      const abort = new AbortController();
      const join = streamProxiedDownload({ ...live, signal: abort.signal }).catch(() => "aborted");
      abort.abort();
      expect(await Promise.race([join, tick()])).toBe("aborted");
      expect(input.limiter.activeCount(key)).toBe(1);
      resume();
      await prepare;
      const tail = await streamProxiedDownload({ ...live, rangeHeader: `bytes=${total - 1024}-` });
      expect((await tail.arrayBuffer()).byteLength).toBe(1024);
      expect(starts.at(-1)).toBe(total - 1024);
    } finally { resume(); authority.abort(); await prepare; }
  });

  it.each(["bytes=4-7", "bytes=-4", null])("keeps ticket identity across a 416 then %s", async rangeHeader => {
    const ac = new AbortController();
    let tag = '"original"';
    const input = request(async (_, init) => {
      const r = new Headers(init.headers).get("range");
      if (r === "bytes=60-63") return new Response(null, { status: 416 });
      if (r === "bytes=0-3" && tag === '"original"') return partial(0, 3, 8, "abcd", tag);
      if (rangeHeader === null) return new Response("abcdefgh", { headers: { etag: tag } });
      return partial(4, 7, 8, "efgh", tag);
    }, "pan115");
    const open = (rangeHeader: string | null) => streamProxiedDownload({ ...input, rangeHeader, ticket: "pin", authority: ac.signal });
    try {
      expect(await (await open("bytes=0-3")).text()).toBe("abcd");
      expect((await open("bytes=60-63")).status).toBe(416);
      tag = '"changed"';
      await expect(open(rangeHeader)).rejects.toThrow(/ETag/);
      expect(input.limiter.activeCount(key)).toBe(0);
    } finally { ac.abort(); }
  });

  it("blocks a mixed public/private DNS answer on the desktop transport before connecting", async () => {
    const lookup = vi.spyOn(dns, "lookup").mockImplementation(((_host: string, _opts: unknown, cb: (err: null, answers: dns.LookupAddress[]) => void) => {
      cb(null, [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }]);
    }) as typeof dns.lookup);
    const { fetchImpl, ...input } = request(vi.fn());
    await expect(streamProxiedDownload(input)).rejects.toThrow(/disallowed private/);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it.each([401, 403, 404, 410, 412, 416, 502, 503, 200, 206, 302, 307, "size", "length", "CERT_HAS_EXPIRED", "ECONNRESET", "ECONNREFUSED", "UND_ERR_SOCKET"])("evicts a cached CDN on %s and restores credentials only at the original host", async status => {
    const hops: string[] = [];
    let generation = 0;
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      const origin = url.includes("cdn.example");
      const headers = new Headers(init.headers);
      expect(headers.get("cookie")).toBe(origin ? "test" : null);
      expect(headers.get("authorization")).toBe(origin ? "fixture" : null);
      hops.push(new URL(url).pathname);
      if (origin) return new Response(null, { status: 302, headers: { location: "https://edge.example/" + ++generation } });
      if (generation === 1 && a === 8) {
        if (status === "size") return partial(a, b, 20, "abcd");
        if (status === "length") return new Response("abc", {
          status: 206, headers: { "Content-Range": "bytes 8-11/16", "Content-Length": "3", etag: '"v1"' },
        });
        if (typeof status === "string") throw new TypeError("fetch failed", { cause: { code: status } });
        if (status === 206) return partial(0, 3, 16, "abcd");
        if (status === 307) return new Response(null, { status, headers: { location: "https://third.example/unexpected" } });
        return new Response(null, { status });
      }
      return partial(a, b, 16, "abcdefghijklmnop".slice(a, b + 1));
    }, "pan115", "?c=1");
    const response = await streamProxiedDownload({ ...input, link: { ...input.link,
      headers: { Cookie: "test", Authorization: "fixture" } } });
    expect(await response.text()).toBe("abcdefghijklmnop");
    expect(hops).toEqual(["/movie", "/1", "/1", "/1", "/movie", "/2", ...(status === 206 ? ["/movie", "/3"] : ["/2"])]);
    expect(input.resolveFreshLink).not.toHaveBeenCalled();
  });

  it.each(["cached-empty", "whole-untagged", "whole-long", "whole-etag", "cached-etag", "cached-range-etag", "cached-long", "cached-truncated", "cached-overflow", "origin-etag", "origin-range"])(
    "fails closed on %s without joining inconsistent bytes", async fault => {
      let origins = 0;
      const input = request(async (url, init) => {
        const [a, b] = range(init);
        if (url.includes("cdn.example")) {
          origins++;
          return new Response(null, { status: 302, headers: { location: "https://edge.example/file" } });
        }
        if (!a) return partial(a, b, 8, "abcd");
        if (fault.startsWith("origin") && origins === 1) return partial(0, 3, 8, "abcd");
        if (fault === "cached-empty") return new Response(null, {
          status: 206, headers: { "Content-Range": "bytes 4-7/8", "Content-Length": "4", etag: '"v1"' },
        });
        if (fault === "whole-untagged") return new Response("efgh");
        if (fault === "whole-long") return new Response("abcdefgh", { headers: { "Content-Length": "8", etag: '"v1"' } });
        if (fault === "whole-etag") return new Response("abcd", { headers: { "Content-Length": "4", etag: '"v2"' } });
        if (fault === "origin-range") return partial(0, 3, 8, "abcd");
        if (fault === "cached-range-etag") return partial(0, 3, 8, "abcd", '"v2"');
        if (fault === "cached-long") return new Response("efghi", {
          status: 206, headers: { "Content-Range": "bytes 4-7/8", "Content-Length": "5", etag: '"v1"' },
        });
        if (fault.endsWith("etag")) return partial(a, b, 8, "efgh", '"v2"');
        return new Response(fault.endsWith("overflow") ? "efghi" : "ef", {
          status: 206, headers: { "Content-Range": "bytes 4-7/8", etag: '"v1"' },
        });
      }, "pan115", "?c=1");
      const response = await streamProxiedDownload(input);
      const reader = response.body!.getReader();
      expect((await reader.read()).value).toEqual(new TextEncoder().encode("abcd"));
      if (fault === "cached-truncated") expect((await reader.read()).value).toEqual(new TextEncoder().encode("ef"));
      await expect(reader.read()).rejects.toThrow(/ETag mismatch|truncated|exceeded|unexpected upstream/);
      expect(origins).toBe(fault.startsWith("origin") ? 2 : 1);
      expect(input.resolveFreshLink).not.toHaveBeenCalled();
      expect(input.limiter.activeCount(key)).toBe(0);
    },
  );

  it.each(["slow", "headers", "body", "expired", "stall", "ttl", "warm", "offline"])("discards a cached redirect on %s and resumes at the first unread byte", async mode => {
    vi.useFakeTimers();
    const hops: string[] = [];
    let generation = 0;
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      hops.push(new URL(url).pathname + ":" + a);
      if (url.includes("cdn.example")) {
        if (mode === "expired" && a && url.includes("movie")) return new Response(null, { status: 403 });
        return new Response(null, { status: 302, headers: { location: "https://edge.example/" + ++generation } });
      }
      if (mode === "stall" && a === 9 && generation === 2) {
        return partial(a, b, 24, new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(a)); } }));
      }
      if (a === 8 && generation === 1 && mode !== "ttl" && mode !== "warm") {
        if (mode === "headers") return new Promise<Response>((_, reject) =>
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
        return partial(a, b, 24, new ReadableStream({
          start(c) {
            c.enqueue(Uint8Array.of(a));
            if (mode === "slow" || mode === "offline") setTimeout(() => c.enqueue(Uint8Array.of(a + 1)), 3000);
            if (mode === "slow") setTimeout(() => {
              if (!init.signal!.aborted) c.enqueue(Uint8Array.of(a + 2));
            }, 5000);
            if (mode === "offline") setTimeout(() => {
              if (init.signal!.aborted) return;
              c.enqueue(Uint8Array.from([10, 11, 12, 13, 14, 15]));
              c.close();
            }, 6000);
          },
        }));
      }
      return partial(a, b, 24, Uint8Array.from({ length: b - a + 1 }, (_, i) => a + i));
    }, "pan115", "?c=1");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=1" });
    if (mode === "offline") input.resolveFreshLink.mockRejectedValue(new Error("drive offline"));
    if (mode === "slow") input.resolveFreshLink.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 1000));
      return { ...input.link, url: "https://cdn.example/fresh?c=1" };
    });
    const response = await streamProxiedDownload({ ...input, chunkSizeBytes: 8 });
    if (mode === "ttl" || mode === "warm") await vi.advanceTimersByTimeAsync(mode === "ttl" ? 90_000 : 89_999);
    const bytes = response.arrayBuffer();
    await Promise.all([bytes, vi.advanceTimersByTimeAsync(20_000)]);
    expect([...new Uint8Array(await bytes)]).toEqual(Array.from({ length: 24 }, (_, i) => i));
    if (mode === "offline") {
      expect(hops).toEqual(["/movie:0", "/1:0", "/1:8", "/movie:16", "/2:16"]);
      expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
      expect(input.limiter.activeCount(key)).toBe(0);
      return;
    }
    if (mode === "warm") {
      expect(hops).toEqual(["/movie:0", "/1:0", "/1:8", "/1:16"]);
      expect(input.resolveFreshLink).not.toHaveBeenCalled();
      expect(input.limiter.activeCount(key)).toBe(0);
      return;
    }
    const resume = mode === "slow" ? 11 : ["body", "expired", "stall"].includes(mode) ? 9 : 8;
    expect(hops).toEqual(["/movie:0", "/1:0", ...(mode === "ttl" ? [] : ["/1:8"]),
      (mode === "slow" ? "/fresh:" : "/movie:") + resume, ...(mode === "expired" ? ["/fresh:9"] : []), "/2:" + resume,
      ...(mode === "stall" ? ["/fresh:10", "/3:10", "/3:16"] : ["/2:16"])]);
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(["slow", "expired", "stall"].includes(mode) ? 1 : 0);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("stops reusing range-bound redirects before a short final part", async () => {
    const requests: string[] = [];
    const data = "abcdefghijklmn";
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      if (url.includes("cdn.example")) return new Response(null, { status: 302, headers: { location: "https://edge.example/" + a } });
      const offset = Number(new URL(url).pathname.slice(1));
      requests.push(offset + ":" + a);
      const end = offset === a ? b : offset + 3;
      return partial(offset, end, data.length, data.slice(offset, end + 1));
    }, "pan115", "?c=1");
    expect(await (await streamProxiedDownload(input)).text()).toBe(data);
    expect(requests).toEqual(["0:0", "0:4", "4:4", "8:8", "12:12"]);
  });

  it("does not reuse a longer signed probe for a short concurrent tail", async () => {
    // Nonzero seek starts two tails concurrently without a 64 KiB probe wait.
    const seek = request(async (url, init) => {
      const [a] = range(init);
      if (url.includes("cdn.example")) return new Response(null, { status: 302, headers: { location: "https://edge.example/" + a } });
      const offset = Number(new URL(url).pathname.slice(1));
      const end = Math.min(10, offset + 3);
      return partial(offset, end, 11, "abcdefghijk".slice(offset, end + 1));
    });
    expect(await (await streamProxiedDownload({ ...seek, rangeHeader: "bytes=1-" })).text()).toBe("bcdefghijk");
  });

  it.each(["before", "after"])("drops a parallel redirect published %s slow eviction", async order => {
    vi.useFakeTimers();
    const origins: number[] = [];
    const data = "abcdefghijklmnopq";
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      if (a === 1) return partial(a, b, 17, "bcde");
      if (url.includes("cdn.example")) {
        origins.push(a);
        if (a === 5) await new Promise(resolve => setTimeout(resolve, 100));
        return new Response(null, { status: 302, headers: { location: "https://edge.example/file" } });
      }
      if (a === 5) return partial(a, b, 17, new ReadableStream({
        start(c) {
          c.enqueue(Uint8Array.of(102));
          setTimeout(() => c.enqueue(Uint8Array.of(103)), 3000);
          setTimeout(() => { c.enqueue(Uint8Array.of(104, 105)); c.close(); }, 6000);
        },
      }));
      if (a === 9 && order === "before") {
        await new Promise(resolve => setTimeout(resolve, 200));
        return partial(a, b, 17, new ReadableStream({
          start(c) { setTimeout(() => { c.enqueue(new TextEncoder().encode("jklm")); c.close(); }, 4800); },
        }));
      }
      if (a === 9) await new Promise(resolve => setTimeout(resolve, 5000));
      return partial(a, b, 17, data.slice(a, b + 1));
    }, "pan115", "?c=2");
    input.resolveFreshLink.mockRejectedValue(new Error("offline"));
    const result = (await streamProxiedDownload({ ...input, rangeHeader: "bytes=1-" })).text();
    await vi.advanceTimersByTimeAsync(6500);
    expect(await result).toBe(data.slice(1));
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(origins).toEqual([5, 9, 13]);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("drops a slow first redirect even when optional renewal fails", async () => {
    vi.useFakeTimers();
    let redirects = 0;
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      if (url.includes("cdn.example")) return new Response(null, { status: 302, headers: { location: "https://edge.example/" + ++redirects } });
      if (a) return partial(a, b, 8, "efgh");
      return partial(a, b, 8, new ReadableStream({
        start(c) {
          c.enqueue(Uint8Array.of(97));
          setTimeout(() => c.enqueue(Uint8Array.of(98)), 3000);
          setTimeout(() => { c.enqueue(Uint8Array.of(99, 100)); c.close(); }, 6000);
        },
      }));
    }, "pan115", "?c=1");
    input.resolveFreshLink.mockRejectedValue(new Error("offline"));
    const result = (await streamProxiedDownload(input)).text();
    await vi.advanceTimersByTimeAsync(6500);
    expect(await result).toBe("abcdefgh");
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(redirects).toBe(2);
  });

  it.each([true, false])("retries a direct socket reset exactly once (recovered=%s)", async recovered => {
    let calls = 0;
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      if (a && (++calls === 1 || !recovered)) throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
      return partial(a, b, 8, "abcd");
    }, "pan115", "?c=1");
    const response = await streamProxiedDownload(input);
    if (recovered) expect(await response.text()).toBe("abcdabcd");
    else await expect(response.text()).rejects.toThrow("fetch failed");
    expect(calls).toBe(2);
    expect(input.resolveFreshLink).not.toHaveBeenCalled();
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it.each(["bytes=0-", "bytes=100-1048675"])("keeps %s on a single 512 KiB probe until 64 KiB has actually drained", async rangeHeader => {
    const start = rangeHeader === "bytes=0-" ? 0 : 100;
    const calls: number[][] = [];
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      calls.push([a, b]);
      return partial(a, b, 106 * 1024 * MiB, new ReadableStream({
        start(c) { c.enqueue(new Uint8Array(4096)); c.enqueue(new Uint8Array(60 * 1024)); },
      }));
    }, "pan115", "?c=2");
    const response = await streamProxiedDownload({ ...input, rangeHeader, chunkSizeBytes: 8 * MiB });
    const reader = response.body!.getReader();
    try {
      await tick();
      expect(calls).toEqual([[start, start + MiB / 2 - 1]]);
      expect((await reader.read()).value?.length).toBe(4096);
      await tick();
      expect(input.limiter.activeCount(key)).toBe(1);
      expect(calls).toHaveLength(1);
      expect((await reader.read()).value?.length).toBe(60 * 1024);
      await tick();
      expect(calls).toHaveLength(2);
      expect(input.limiter.activeCount(key)).toBe(2);
    } finally { await reader.cancel(); }
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("releases the 115 probe for immediate index and resume seeks, and cuts off all sockets on revoke", async () => {
    const total = 106 * 1024 * MiB;
    const starts: number[] = [];
    let open = 0;
    let peak = 0;
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      starts.push(a);
      peak = Math.max(peak, ++open);
      return partial(a, Math.min(b, total - 1), total, new ReadableStream({
        start(c) { c.enqueue(new Uint8Array(4096)); },
        cancel() { open--; },
      }));
    }, "pan115", "?c=2");
    const ac = new AbortController();
    for (const offset of [0, total - 65536, 32 * MiB]) {
      const result = await streamProxiedDownload({ ...input, signal: ac.signal, chunkSizeBytes: 8 * MiB, rangeHeader: "bytes=" + offset + "-" });
      const reader = result.body!.getReader();
      expect((await reader.read()).value?.length).toBe(4096);
      if (offset === 32 * MiB) ac.abort();
      else await reader.cancel();
      await tick();
      expect(open).toBe(0);
      expect(input.limiter.activeCount(key)).toBe(0);
    }
    expect(starts).toEqual([0, total - 65536, 32 * MiB, 33 * MiB]);
    expect(peak).toBe(2);
  });

  it.each([["pan115", 6, 2], ["quark", 8, 3]] as const)("fills only the %s window behind a blocked seek", async (provider, width, cap) => {
    const calls: number[][] = [];
    let peak = 0;
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      calls.push([a, b]);
      peak = Math.max(peak, input.limiter.activeCount(key));
      return partial(a, b, 106 * 1024 * MiB, a === MiB ? new ReadableStream() : new Uint8Array(b - a + 1));
    }, provider, "?c=8");
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=" + MiB + "-", chunkSizeBytes: 8 * MiB });
    try {
      await tick();
      const edges = [1, 2, 4, 8, 16, 24, 32, 40, 48];
      expect(calls).toEqual(Array.from({ length: width }, (_, i) => [edges[i]! * MiB, edges[i + 1]! * MiB - 1]));
      expect(peak).toBe(cap);
    } finally { await response.body!.cancel(); }
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("evicts a 100 KiB/s edge once and resumes the unread suffix at more than twice its rate", async () => {
    vi.useFakeTimers();
    const total = 2 * MiB + 1;
    let offset = 1;
    const calls: number[] = [];
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      calls.push(a);
      if (a > MiB || url.includes("fresh")) return partial(a, b, total, new Uint8Array(b - a + 1).fill(7));
      return partial(a, b, total, new ReadableStream({
        async pull(c) {
          await new Promise(resolve => setTimeout(resolve, 100));
          if (init.signal!.aborted) return;
          const size = Math.min(10240, b - offset + 1);
          c.enqueue(new Uint8Array(size).fill(7));
          offset += size;
          if (offset > b) c.close();
        },
      }, { highWaterMark: 0 }));
    }, "pan115", "?c=2");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=2" });
    const start = Date.now();
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=1-", chunkSizeBytes: 2 * MiB });
    const result = response.arrayBuffer().then(data => ({ data, elapsed: Date.now() - start }));
    await vi.advanceTimersByTimeAsync(22_000);
    const { data, elapsed } = await result;
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([1, MiB + 1, offset]);
    expect(elapsed).toBeGreaterThanOrEqual(4500);
    expect(data.byteLength * 1000 / elapsed).toBeGreaterThan(200 * 1024);
    expect(Buffer.compare(Buffer.from(data), Buffer.alloc(total - 1, 7))).toBe(0);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("keeps the head and newly scheduled tails alive when an optional link renewal rejects", async () => {
    vi.useFakeTimers();
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      if (a > 1) {
        if (a === 9) await new Promise(resolve => setTimeout(resolve, 4700));
        return partial(a, b, 25, Uint8Array.from({ length: 8 }, (_, i) => a + i));
      }
      let n = a;
      return partial(a, b, 25, new ReadableStream({
        async pull(c) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          if (init.signal!.aborted) return;
          c.enqueue(Uint8Array.of(n++));
          if (n > b) c.close();
        },
      }, { highWaterMark: 0 }));
    }, "pan115");
    input.resolveFreshLink.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 500));
      throw new Error("temporary API failure");
    });
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=1-", chunkSizeBytes: 8 });
    const body = response.arrayBuffer().then(buffer => Array.from(new Uint8Array(buffer)), String);
    await vi.advanceTimersByTimeAsync(9000);
    expect(await body).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("continues reading a progressing edge if its replacement link cannot be obtained", async () => {
    vi.useFakeTimers();
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      let next = a;
      return partial(a, b, 9, new ReadableStream({
        async pull(c) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          if (init.signal!.aborted) return;
          c.enqueue(Uint8Array.of(next++));
          if (next > b) c.close();
        },
      }, { highWaterMark: 0 }));
    }, "pan115");
    input.resolveFreshLink.mockRejectedValue(new Error("drive temporarily unavailable"));
    const res = await streamProxiedDownload({ ...input, rangeHeader: "bytes=1-", chunkSizeBytes: 8 });
    const body = res.arrayBuffer().then(x => Array.from(new Uint8Array(x)), String);
    await vi.advanceTimersByTimeAsync(9000);
    expect(await body).toEqual([1,2,3,4,5,6,7,8]);
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("accumulates active slow reads across short queue pauses", async () => {
    vi.useFakeTimers();
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      if (url.includes("fresh")) return partial(a, b, 13, new Uint8Array(b - a + 1));
      return partial(a, b, 13, new ReadableStream({
        async pull(c) {
          await new Promise(resolve => setTimeout(resolve, 900));
          if (!init.signal!.aborted) c.enqueue(Uint8Array.of(1));
        },
      }, { highWaterMark: 0 }));
    }, "pan115");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh" });
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=1-", chunkSizeBytes: 12 });
    const reader = response.body!.getReader();
    try {
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(1000);
        await reader.read();
      }
      expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    } finally { await reader.cancel(); }
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("releases a stalled tail without requesting a new link during a pause", async () => {
    vi.useFakeTimers();
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      return partial(a, b, 9, new ReadableStream({
        start(c) { if (a === 1) c.enqueue(Uint8Array.of(1)); },
      }));
    }, "pan115");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=2" });
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=1-" });
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(input.resolveFreshLink).not.toHaveBeenCalled();
      expect(input.limiter.activeCount(key)).toBe(1);
    } finally { await response.body!.cancel().catch(() => {}); }
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("allows the second slow but progressing edge to finish without a second retry", async () => {
    vi.useFakeTimers();
    const input = request(async (_, init) => {
      const [a, b] = range(init);
      let pos = a;
      return partial(a, b, 13, new ReadableStream({
        async pull(c) {
          await new Promise(resolve => setTimeout(resolve, 1_000));
          if (init.signal!.aborted) return;
          c.enqueue(Uint8Array.of(pos++));
          if (pos > b) c.close();
        },
      }, { highWaterMark: 0 }));
    }, "pan115");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=2" });
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=1-", chunkSizeBytes: 12 });
    const body = response.arrayBuffer().then(data => Array.from(new Uint8Array(data)), String);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await body).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("shares the 48 MiB read-ahead budget across competing files and restores it after cancel", async () => {
    const limiter = new UpstreamConcurrencyLimiter();
    const counts = [0, 0, 0];
    const open = async (id: number) => {
      const input = request(async (_, init) => {
        const [a, b] = range(init);
        counts[id] = counts[id]! + 1;
        return partial(a, b, 64 * MiB, a === 1 ? new ReadableStream() : new Uint8Array(b - a + 1));
      });
      const response = await streamProxiedDownload({ ...input, limiter, fileId: String(id), rangeHeader: "bytes=1-", chunkSizeBytes: 8 * MiB });
      await tick();
      return response;
    };
    const first = await open(0);
    const second = await open(1);
    try { expect(counts).toEqual([8, 2, 0]); }
    finally { await first.body!.cancel(); await second.body!.cancel(); }
    const last = await open(2);
    try { expect(counts[2]).toBe(8); }
    finally { await last.body!.cancel(); }
  });

  it("overlaps both handshake and body reads without delaying the first byte", async () => {
    vi.useFakeTimers();
    const payload = new Uint8Array(12 * MiB);
    for (let n = 0; n < payload.length; n++) payload[n] = (n * 31 + (n >>> 16)) % 251;
    const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    async function transfer(provider: string, query: string) {
      const startTime = Date.now();
      let first = -1;
      let active = 0;
      let peak = 0;
      const input = request(async (_url, init) => {
        const [start, end] = range(init);
        peak = Math.max(peak, ++active);
        await delay(50);
        let offset = start;
        return partial(start, end, payload.length, new ReadableStream<Uint8Array>({
          async pull(c) {
            await delay(25);
            c.enqueue(payload.subarray(offset, offset += MiB / 4));
            if (offset === end + 1) { active--; c.close(); }
          },
        }, { highWaterMark: 0 }));
      }, provider, query);
      const received = new Uint8Array(payload.length);
      let offset = 0;
      const done = streamProxiedDownload({ ...input, chunkSizeBytes: MiB }).then(async response => {
        const reader = response.body!.getReader();
        for (;;) {
          const item = await reader.read();
          if (item.done) return Date.now() - startTime;
          if (first < 0) first = Date.now() - startTime;
          received.set(item.value, offset);
          offset += item.value.length;
        }
      });
      await vi.advanceTimersByTimeAsync(2_000);
      const elapsed = await done;
      expect(first).toBe(75);
      expect(offset).toBe(payload.length);
      expect(Buffer.compare(received, payload)).toBe(0);
      expect(active).toBe(0);
      expect(input.limiter.activeCount(key)).toBe(0);
      return { elapsed, peak };
    }
    const serial = await transfer("pan115", "?c=1");
    expect(serial).toEqual({ elapsed: 1850, peak: 1 });
    // The smaller first range adds a handshake. Prefetch waits for 64 KiB of downstream reads.
    for (const query of ["?c=2", ""]) {
      const two = await transfer("pan115", query);
      expect(two.peak).toBe(2);
      expect(two.elapsed).toBeLessThanOrEqual(serial.elapsed / 2 + 100);
    }
    const three = await transfer("quark", "");
    expect(three.peak).toBe(3);
    expect(three.elapsed).toBeLessThanOrEqual(serial.elapsed / 3 + 100);
  });

  it("stitches exact random spans across out-of-order completions, short tails and large offsets", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 32 }), fc.integer({ min: 0, max: 106 * 1024 * MiB }),
      fc.integer({ min: 1, max: 300 }), fc.boolean(), fc.constantFrom("quark", "uc", "pan123", "guangya", "tianyi", "pan115"),
      async (size, start, count, bounded, provider) => {
        const requested = size + count;
        const total = start + requested + (bounded ? size + 7 : 0);
        const end = bounded ? start + requested - 1 : total + 7;
        const data = Uint8Array.from({ length: total - start }, (_, i) => (i + start) % 251);
        const input = request(async (_url, init) => {
          const [a, b] = range(init);
          expect(b).toBe(Math.min(a + size - 1, start + requested - 1));
          if ((a - start) % (2 * size) === 0) await tick();
          return partial(a, b, total, data.slice(a - start, b - start + 1));
        }, provider);
        const res = await streamProxiedDownload({ ...input, rangeHeader: `bytes=${start}-${end}`, chunkSizeBytes: size });
        expect(res.headers.get("content-range")).toBe(`bytes ${start}-${start + requested - 1}/${total}`);
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(data.slice(0, requested));
        expect(input.limiter.activeCount(key)).toBe(0);
      },
    ), { numRuns: 40, examples: [[4, 123, 5, true, "uc"], [7, 0, 10, false, "pan115"]] });
  });

  it.each([true, false])("bounds paused downloads and keeps NAS serial (desktop %s)", async desktop => {
    vi.stubEnv("MEDIA_TRACK_DESKTOP", desktop ? "1" : "0");
    const ranges: Array<readonly [number, number]> = [];
    let pulls = 0;
    const input = request(async (_url, init) => {
      const [a, b] = range(init);
      ranges.push([a, b]);
      let left = b - a + 1;
      return partial(a, b, 106 * 1024 * MiB, new ReadableStream<Uint8Array>({
        pull(c) {
          pulls++;
          const bytes = Math.min(left, MiB);
          c.enqueue(new Uint8Array(bytes));
          left -= bytes;
          if (!left) c.close();
        },
      }, { highWaterMark: 0 }));
    });
    const res = await streamProxiedDownload({ ...input, chunkSizeBytes: 16 * MiB });
    try {
      await tick();
      await tick();
      expect(ranges).toEqual(desktop
        ? [[0, MiB / 2 - 1]]
        : [[0, 16 * MiB - 1]]);
      expect(pulls).toBe(1);
    } finally { await res.body!.cancel(); }
  });

  it.each([1, 2])("holds every c=%i slot through seek until cancellation settles, then revokes the replacement", async cap => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const cancels: Array<() => void> = [];
    const signals: AbortSignal[] = [];
    let open = 0;
    let peak = 0;
    const input = request(async (_url, init) => {
      const [a, b] = range(init);
      signals.push(init.signal!);
      peak = Math.max(peak, ++open);
      return partial(a, b, 80, new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(Uint8Array.of(a)); },
        cancel() { return new Promise<void>(resolve => cancels.push(() => { open--; resolve(); })); },
      }));
    }, "pan115", `?c=${cap}`);
    const original = await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-" });
    const reader = original.body!.getReader();
    await reader.read();
    await tick();
    expect(open).toBe(cap);
    let seekReturned = false;
    const seek = reader.cancel("seek").then(() => { seekReturned = true; });
    const revoke = new AbortController();
    const replacement = streamProxiedDownload({ ...input, rangeHeader: "bytes=32-", signal: revoke.signal });
    await tick();
    await vi.advanceTimersByTimeAsync(1_010);
    expect(seekReturned).toBe(true);
    await vi.advanceTimersByTimeAsync(44_000);
    expect(cancels).toHaveLength(cap);
    expect(signals).toHaveLength(cap);
    expect(signals.every(s => s.aborted)).toBe(true);
    expect(input.limiter.activeCount(key)).toBe(cap);
    cancels.splice(0).forEach(f => f());
    await seek;
    const next = await replacement;
    await tick();
    expect(open).toBe(cap);
    revoke.abort(new Error("revoked"));
    await expect(next.arrayBuffer()).rejects.toThrow("revoked");
    expect(signals.every(s => s.aborted)).toBe(true);
    cancels.splice(0).forEach(f => f());
    await tick();
    expect(open).toBe(0);
    expect(peak).toBe(cap);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it.each(["etag", "range", "status", "truncated", "overflow", "redirect"])(
    "fails on a bad prefetch (%s) even while the head is blocked", async failure => {
      let cancelled = 0;
      const signals: AbortSignal[] = [];
      const input = request(async (_url, init) => {
        const [a, b] = range(init);
        signals.push(init.signal!);
        const blocked = () => new ReadableStream<Uint8Array>({ cancel() { cancelled++; } });
        if (a === 4) return partial(a, b, 80, blocked());
        if (failure === "redirect") return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/" } });
        if (failure === "status") return new Response(blocked(), { status: 503 });
        if (failure === "truncated" || failure === "overflow") return partial(a, b, 80, failure === "truncated" ? "abc" : "abcde");
        const shift = failure === "range" ? 1 : 0;
        return partial(a + shift, b + shift, 80, blocked(), failure === "etag" ? '"v2"' : '"v1"');
      }, "pan115", "?c=2");
      const res = await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-" });
      await tick();
      try {
        expect(signals).toHaveLength(2);
        await expect(res.body!.getReader().read()).rejects.toThrow(/ETag|unexpected|truncated|exceeded|private\/internal/);
        expect(signals.every(s => s.aborted)).toBe(true);
        expect(cancelled).toBe(["etag", "range", "status"].includes(failure) ? 2 : 1);
        expect(input.limiter.activeCount(key)).toBe(0);
      } finally { await res.body?.cancel().catch(() => {}); }
    },
  );

  it("shares one renewal across failed tails and honors a tighter c on the new link", async () => {
    const ranges: string[] = [];
    const data = "abcdefghijklmnopqrstuv";
    let active = 0;
    let freshPeak = 0;
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      const fresh = url.includes("fresh");
      ranges.push(`${fresh ? "new" : "old"}:${a}`);
      if (a > 4 && !fresh) return new Response("expired", { status: a === 8 ? 403 : 412 });
      active++;
      if (fresh) freshPeak = Math.max(freshPeak, active);
      return partial(a, b, data.length, new ReadableStream<Uint8Array>({
        async pull(c) {
          await tick();
          c.enqueue(new TextEncoder().encode(data.slice(a, b + 1)));
          active--;
          c.close();
        },
      }));
    }, "uc", "?c=3");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=1" });
    const res = await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-" });
    expect(await res.text()).toBe(data.slice(4));
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(freshPeak).toBe(1);
    expect(ranges).toEqual(["old:4", "old:8", "old:12", "new:8", "new:12", "new:16", "new:20"]);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it.each(["headers", "body"])("renews only the unread suffix after an idle %s timeout", async stage => {
    vi.useFakeTimers();
    const ranges: string[] = [];
    let aborted = false;
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      ranges.push(`${a}-${b}`);
      if (!a || url.includes("fresh")) return partial(a, b, 12, "abcdefghijkl".slice(a, b + 1));
      if (a === 8) return new Response("stale sibling", { status: 404 });
      init.signal!.addEventListener("abort", () => { aborted = true; });
      if (stage === "headers") return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
      return partial(a, b, 12, new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("ef")); } }));
    }, "pan115", "?c=2");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=2" });
    const release = await input.limiter.acquire(key, 2);
    const res = await streamProxiedDownload(input);
    const result = res.text().catch(e => e).finally(release);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(aborted).toBe(true);
    expect(await result).toBe("abcdefghijkl");
    expect(ranges.slice(0, 2)).toEqual(["0-3", "4-7"]);
    expect(ranges.slice(2).sort()).toEqual([stage === "headers" ? "4-7" : "6-7", "8-11"]);
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(input.limiter.activeCount(key)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["queued", "headers"])("revokes a pending prefetch at %s without leaking a waiter", async stage => {
    const revoke = new AbortController();
    const signals: AbortSignal[] = [];
    const input = request(async (_url, init) => {
      signals.push(init.signal!);
      if (signals.length === 1) return partial(4, 7, 80, new ReadableStream());
      return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
    }, "pan115", "?c=2");
    const release = await input.limiter.acquire(key, 2);
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-", signal: revoke.signal });
    await tick();
    expect(signals).toHaveLength(1);
    if (stage === "headers") {
      release();
      await tick();
      expect(signals).toHaveLength(2);
    }
    revoke.abort(new Error("seat revoked"));
    if (stage === "queued") release();
    expect(signals.every(s => s.aborted)).toBe(true);
    await expect(response.arrayBuffer()).rejects.toThrow("seat revoked");
    await tick();
    expect(input.limiter.activeCount(key)).toBe(0);
    expect(input.resolveFreshLink).not.toHaveBeenCalled();
    expect(signals).toHaveLength(stage === "queued" ? 1 : 2);
  });

  it("probes an unknown-size full desktop GET and keeps a redirected c=1 across all ranges", async () => {
    const data = "abcdefghij";
    const ranges: string[] = [];
    let second!: ReadableStreamDefaultController<Uint8Array>;
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      if (url.endsWith("movie")) {
        return new Response(null, { status: 302, headers: { location: "https://cdn.example/media" + (a ? "" : "?c=1") } });
      }
      if (a && url.endsWith("?c=1")) return new Response(null, { status: 403 });
      if (a) expect(url).toBe("https://cdn.example/media");
      ranges.push(`${a}-${b}`);
      if (a === 4) return partial(a, b, data.length, new ReadableStream({ start(c) { second = c; } }));
      return partial(a, b, data.length, data.slice(a, b + 1));
    }, "tianyi");
    const response = await streamProxiedDownload({ ...input, rangeHeader: null });
    await tick();
    expect(ranges).toEqual(["0-3"]);
    let admitted = false;
    const competing = input.limiter.acquire(key, 2).then(release => { admitted = true; release(); });
    await tick();
    expect(admitted).toBe(false);
    expect(response.status).toBe(200);
    expect(response.headers.has("content-range")).toBe(false);
    expect(response.headers.get("content-length")).toBe("10");
    const result = response.text();
    await tick();
    expect(ranges).toEqual(["0-3", "4-7"]);
    await competing;
    second.enqueue(new TextEncoder().encode("efgh"));
    await tick();
    expect(ranges).toHaveLength(2);
    second.close();
    expect(await result).toBe(data);
    expect(ranges).toEqual(["0-3", "4-7", "8-9"]);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("accepts a complete known-size desktop GET when the CDN ignores the optional probe", async () => {
    const input = request(async () => new Response(new Uint8Array(MiB), { headers: { "Content-Length": String(MiB) } }));
    const full = { ...input, chunkSizeBytes: 2 * MiB, link: { ...input.link, fileSize: MiB } };
    const response = await streamProxiedDownload({ ...full, rangeHeader: null });
    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBe(MiB);
    expect((await streamProxiedDownload(full)).status).toBe(502);
    for (const n of [MiB, MiB - 1, MiB + 1]) {
      const noLength = await streamProxiedDownload({ ...full, rangeHeader: null, fetchImpl: async () => new Response(new Uint8Array(n)) });
      if (n === MiB) expect((await noLength.arrayBuffer()).byteLength).toBe(n);
      else await expect(noLength.arrayBuffer()).rejects.toThrow("size mismatch");
    }
  });

  it("allows a whole 200 when probing an unknown-size full GET", async () => {
    const input = request(async () => new Response("video"));
    const full = await streamProxiedDownload({ ...input, rangeHeader: null });
    expect(full.status).toBe(200);
    expect(await full.text()).toBe("video");
    expect((await streamProxiedDownload(input)).status).toBe(502);
    expect((await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-7" })).status).toBe(502);
  });

  it("counts an uncapped head when renewal discovers c=1 and never times out a queued tail", async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      seen.push(`${a}:${url.endsWith("c=1")}`);
      if (a > 4 && !url.endsWith("c=1")) return new Response("expired", { status: 403 });
      return partial(a, b, 12, a > 4 ? "efgh" : "abcd");
    });
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=1" });
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-" });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(seen).toEqual(["4:false", "8:false"]);
    expect(input.limiter.activeCount(key)).toBe(1);
    expect(await response.text()).toBe("abcdefgh");
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("does not spend network timeout or refresh valid links while two players share both c=2 slots", async () => {
    vi.useFakeTimers();
    const input = request(async (_url, init) => {
      const [a, b] = range(init);
      return partial(a, b, 8, a ? "efgh" : "abcd");
    }, "pan115", "?c=2");
    const players = await Promise.all([streamProxiedDownload(input), streamProxiedDownload(input)]);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(input.limiter.activeCount(key)).toBe(2);
    expect(input.resolveFreshLink).not.toHaveBeenCalled();
    expect(await Promise.all(players.map(p => p.text()))).toEqual(["abcdefgh", "abcdefgh"]);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("suspends a pending tail read when its buffered prefix fills the promoted head", async () => {
    vi.useFakeTimers();
    let first!: ReadableStreamDefaultController<Uint8Array>;
    let tail!: ReadableStreamDefaultController<Uint8Array>;
    const input = request(async (_url, init) => {
      const [a, b] = range(init);
      return partial(a, b, 12, new ReadableStream({
        start(c) {
          if (a > 4) { tail = c; c.enqueue(new TextEncoder().encode("ef")); }
          else first = c;
        },
      }));
    }, "pan115");
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-" });
    const reader = response.body!.getReader();
    await vi.advanceTimersByTimeAsync(1);
    first.enqueue(new TextEncoder().encode("abcd"));
    first.close();
    expect((await reader.read()).value).toEqual(new TextEncoder().encode("abcd"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(input.resolveFreshLink).not.toHaveBeenCalled();
    expect((await reader.read()).value).toEqual(new TextEncoder().encode("ef"));
    tail.enqueue(new TextEncoder().encode("gh"));
    tail.close();
    expect((await reader.read()).value).toEqual(new TextEncoder().encode("gh"));
    expect((await reader.read()).done).toBe(true);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("fails a stalled body promptly but reserves its slot until cancellation actually settles", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const input = request(async () => partial(0, 3, 8, new ReadableStream({
      cancel() { return new Promise<void>(resolve => { finish = resolve; }); },
    })), "pan115", "?c=1");
    const response = await streamProxiedDownload(input);
    let error: unknown;
    const done = response.text().catch(e => { error = e; });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(String(error)).toMatch(/cancel/i);
    expect(input.limiter.activeCount(key)).toBe(1);
    expect(input.resolveFreshLink).not.toHaveBeenCalled();
    finish();
    await done;
    await vi.advanceTimersByTimeAsync(0);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("registers a tighter redirect before releasing the old slot to another player", async () => {
    let redirect!: (r: Response) => void;
    const input = request(async url => url.includes("next")
      ? partial(0, 3, 4, "abcd") : new Promise<Response>(r => { redirect = r; }), "pan115", "?c=2");
    const releaseHead = await input.limiter.acquire(key, 2);
    const opening = streamProxiedDownload(input);
    await tick();
    let admitted = false;
    const other = input.limiter.acquire(key, 2).then(release => { admitted = true; return release; });
    let secondAdmitted = false;
    const second = input.limiter.acquire(key, 2).then(release => { secondAdmitted = true; release(); });
    let close!: () => void;
    redirect(new Response(new ReadableStream({
      cancel() { return new Promise<void>(resolve => { close = resolve; }); },
    }), { status: 302, headers: { location: "https://cdn.example/next?c=1" } }));
    await tick();
    expect(admitted).toBe(false);
    releaseHead();
    await tick();
    const premature = admitted;
    close();
    const releaseOther = await other;
    await tick();
    expect(secondAdmitted).toBe(false);
    releaseOther();
    await second;
    expect(premature).toBe(false);
    expect(await (await opening).text()).toBe("abcd");
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("revalidates a renewed link that expires in the slot queue before dispatch", async () => {
    vi.useFakeTimers();
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      if (a === 4) return partial(4, 7, 12, "abcd");
      if (!url.includes("new")) return new Response(null, { status: 403 });
      expect(url).toContain("new2");
      return partial(a, b, 12, "efgh");
    }, "pan115", "?c=2");
    for (const id of [1, 2]) input.resolveFreshLink.mockResolvedValueOnce({
      ...input.link, url: `https://cdn.example/new${id}?c=1`, ttlMs: 30_000,
    });
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-" });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await response.text()).toBe("abcdefgh");
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(2);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("waits for ongoing renewal before filling a newly opened slot", async () => {
    let renew!: () => void;
    const stale: number[] = [];
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      if (!url.includes("fresh")) {
        stale.push(a);
        if (a) return new Response(null, { status: a === 4 ? 403 : 404 });
      }
      return partial(a, b, 12, "abcdefghijkl".slice(a, b + 1));
    }, "pan115");
    input.resolveFreshLink.mockImplementation(() => new Promise(resolve => {
      renew = () => resolve({ ...input.link, url: "https://cdn.example/fresh" });
    }));
    const response = await streamProxiedDownload(input);
    await tick();
    const result = response.text().catch(error => error);
    await tick();
    renew();
    expect(await result).toBe("abcdefghijkl");
    expect(stale).toEqual([0, 4]);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("does not relay an internal 416 probe to a full GET of an empty file", async () => {
    const input = request(async () => new Response(null, { status: 416, headers: { "Content-Range": "bytes */0" } }));
    const full = await streamProxiedDownload({ ...input, rangeHeader: null });
    expect(full.status).toBe(200);
    expect(full.headers.get("content-length")).toBe("0");
    expect(full.headers.has("content-range")).toBe(false);
    expect((await streamProxiedDownload(input)).status).toBe(416);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it.each(["seek", "read"])("bounds %s while a redirect body is still closing and holds its slot", async mode => {
    vi.useFakeTimers();
    let close!: () => void;
    const input = request(async (_url, init) => {
      const [a] = range(init);
      if (a === 4) return partial(4, 7, 12, "abcd");
      return new Response(new ReadableStream({
        cancel() { return new Promise<void>(resolve => { close = resolve; }); },
      }), { status: 302, headers: { location: "https://cdn.example/next" } });
    }, "pan115");
    const response = await streamProxiedDownload({ ...input, rangeHeader: "bytes=4-" });
    await vi.advanceTimersByTimeAsync(1);
    let returned = false;
    const finished = mode === "seek" ? response.body!.cancel().then(() => { returned = true; })
      : response.text().catch(error => { returned = /cancel/.test(String(error)); });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(returned).toBe(true);
    expect(input.limiter.activeCount(key)).toBe(1);
    close();
    await finished;
    await vi.advanceTimersByTimeAsync(0);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("carries cached link age through a viewer copy and a startup slot wait", async () => {
    vi.useFakeTimers();
    const input = request(async (url) => {
      expect(url).toContain("fresh");
      return partial(0, 3, 4, "abcd");
    }, "pan115", "?c=1");
    const storage = { id: input.storageId, provider: input.provider } as ConnectedStorage;
    const getDownloadUrl = vi.fn(async () => ({ ...input.link, ttlMs: 60_000 }));
    vi.spyOn(runtime, "createPlaybackExecutorForStorage").mockReturnValue({ getDownloadUrl } as unknown as ReturnType<typeof runtime.createPlaybackExecutorForStorage>);
    const resolve = () => resolveCachedDriveDownloadLink({ storage, fileId: input.fileId, cache: input.cache });
    await resolve();
    await vi.advanceTimersByTimeAsync(55_000);
    const cached = await resolve();
    expect(getDownloadUrl).toHaveBeenCalledTimes(1);
    const release = await input.limiter.acquire(key, 1);
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=1" });
    const opening = streamProxiedDownload({ ...input, link: { ...cached, supportsRedirect: false } });
    await vi.advanceTimersByTimeAsync(10_000);
    release();
    expect(await (await opening).text()).toBe("abcd");
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("publishes a renewal before a nonempty 403 can release its slot to a queued sibling", async () => {
    const old: number[] = [];
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      if (!url.includes("fresh")) {
        old.push(a);
        if (a) return new Response("expired", { status: a === 4 ? 403 : 404 });
      }
      return partial(a, b, 12, "abcdefghijkl".slice(a, b + 1));
    }, "pan115", "?c=2");
    const release = await input.limiter.acquire(key, 2);
    input.resolveFreshLink.mockImplementation(async () => {
      await tick();
      return { ...input.link, url: "https://cdn.example/fresh?c=2" };
    });
    const response = await streamProxiedDownload(input);
    const text = await response.text().finally(release);
    expect(text).toBe("abcdefghijkl");
    expect(old).toEqual([0, 4]);
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it.each([416, 403, 206])("bounds cancellation of initial HTTP %i before releasing that slot", async status => {
    vi.useFakeTimers();
    const ac = new AbortController();
    let close!: () => void;
    const input = request(async () => {
      if (status === 206) ac.abort(new Error("seek"));
      return new Response(new ReadableStream({
        cancel() { return new Promise<void>(resolve => { close = resolve; }); },
      }), { status, headers: { "Content-Range": status === 416 ? "bytes */0" : "bytes 0-3/8" } });
    }, "pan115");
    input.resolveFreshLink.mockImplementation(() => new Promise(() => {}));
    let result: unknown;
    const done = streamProxiedDownload({ ...input, rangeHeader: null, signal: ac.signal })
      .then(response => { result = response.status; }, error => { result = String(error); });
    await vi.advanceTimersByTimeAsync(1_100);
    if (status === 416) expect(result).toBe(200);
    else expect(result).toMatch(/seek|cancel/);
    expect(input.limiter.activeCount(key)).toBe(1);
    close();
    await done;
    await vi.advanceTimersByTimeAsync(0);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("shares a redirected c=1 slot between NAS players even on uncapped starting URLs", async () => {
    vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
    let calls = 0;
    const input = request(async url => {
      calls++;
      if (url.includes("movie")) return new Response(null, { status: 302, headers: { location: "https://cdn.example/final?c=1" } });
      return partial(0, 3, 4, "abcd");
    });
    const one = await streamProxiedDownload(input);
    const two = streamProxiedDownload(input);
    await tick();
    expect(calls).toBe(2);
    expect(await one.text()).toBe("abcd");
    expect(await (await two).text()).toBe("abcd");
    expect(calls).toBe(4);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("does not evict or renew healthy 115 dual lanes when throughput fluctuates ~3 MB/s vs ~8 MB/s", async () => {
    vi.useFakeTimers();
    const total = 64 * MiB;
    const ranges: string[] = [];
    const input = request(async (_url, init) => {
      const [a, b] = range(init);
      ranges.push(`${a}-${b}`);
      // Nonzero start (1 MiB) with 16 MiB chunks: part 0 = [1,9) MiB, part 1 = [9,17) MiB, part 2 = [17,33) MiB.
      // Lane 0 fluctuates 1.5 MiB then 3.3 MiB per 800ms (~3 MB/s avg);
      // Lane 1/2 burst 6.8 MiB per 800ms (~8.5 MB/s). Both are completely healthy.
      const isSlowHealthyLane = a === MiB;
      const schedule = isSlowHealthyLane
        ? [
            [400, 750 * 1024],
            [800, 750 * 1024],
            [1200, 1650 * 1024],
            [1600, 1650 * 1024],
            [2000, 1650 * 1024],
            [2400, 2000 * 1024],
          ]
        : [
            [200, 1700 * 1024],
            [400, 1700 * 1024],
            [600, 1700 * 1024],
            [800, 1700 * 1024],
            [1000, 1700 * 1024],
            [1200, 1700 * 1024],
          ];
      let sent = 0;
      const span = b - a + 1;
      return partial(a, b, total, new ReadableStream<Uint8Array>({
        start(c) {
          for (const [delayMs, size] of schedule) {
            setTimeout(() => {
              if (init.signal!.aborted || sent >= span) return;
              const n = Math.min(size!, span - sent);
              sent += n;
              c.enqueue(new Uint8Array(n).fill(a === MiB ? 1 : 2));
              if (sent >= span) c.close();
            }, delayMs);
          }
          setTimeout(() => {
            if (init.signal!.aborted || sent >= span) return;
            const n = span - sent;
            sent += n;
            c.enqueue(new Uint8Array(n).fill(a === MiB ? 1 : 2));
            c.close();
          }, 2600);
        },
      }));
    }, "pan115", "?c=2");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=2" });
    const response = await streamProxiedDownload({
      ...input, ticket: "fluctuate", rangeHeader: `bytes=${MiB}-${33 * MiB - 1}`, chunkSizeBytes: 16 * MiB,
    });
    const bodyPromise = response.arrayBuffer();
    await vi.advanceTimersByTimeAsync(10_000);
    const data = await bodyPromise;
    expect(data.byteLength).toBe(32 * MiB);
    expect(input.resolveFreshLink).not.toHaveBeenCalled();
    expect(ranges).toEqual([
      `${MiB}-${9 * MiB - 1}`,
      `${9 * MiB}-${17 * MiB - 1}`,
      `${17 * MiB}-${33 * MiB - 1}`,
    ]);
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("releases a promoted 16 MiB head reservation after output drains so lane 2 never starves under the 48 MiB budget", async () => {
    const total = 128 * MiB;
    const active = new Map<number, ReadableStreamDefaultController<Uint8Array>>();
    const started: number[] = [];
    const input = request(async (_url, init) => {
      const [a, b] = range(init);
      started.push(a);
      return partial(a, b, total, new ReadableStream<Uint8Array>({
        start(c) {
          active.set(a, c);
        },
      }));
    }, "pan115", "?c=2");
    const response = await streamProxiedDownload({
      ...input, ticket: "pipeline", rangeHeader: `bytes=${MiB}-`, chunkSizeBytes: 16 * MiB,
    });
    const reader = response.body!.getReader();
    try {
      await tick();
      const p0 = MiB;
      const p1 = MiB + 8 * MiB;
      const p2 = MiB + 16 * MiB;
      const p3 = MiB + 32 * MiB;
      const p4 = MiB + 48 * MiB;
      expect(started).toEqual([p0, p1]);
      // Finish part 0 so part 1 (8 MiB, reserved) promotes to head, and part 2 (16 MiB) starts.
      active.get(p0)!.enqueue(new Uint8Array(8 * MiB));
      active.get(p0)!.close();
      await reader.read();
      await tick();
      expect(started).toEqual([p0, p1, p2]);
      // Deliver part 1 prefix while keeping it open; part 2 finishes into RAM (16 MiB).
      active.get(p1)!.enqueue(new Uint8Array(4 * MiB));
      active.get(p2)!.enqueue(new Uint8Array(16 * MiB));
      active.get(p2)!.close();
      await reader.read();
      await tick();
      // Now part 1 is still open on lane 1; part 3 (16 MiB) starts on lane 2.
      expect(started).toEqual([p0, p1, p2, p3]);
      // Part 3 finishes (16 MiB) while part 2 (16 MiB) is also in RAM (total 32 MiB actual bytes).
      // Because part 1 already drained its buffered prefix to output, it must not block part 4 (16 MiB)!
      active.get(p3)!.enqueue(new Uint8Array(16 * MiB));
      active.get(p3)!.close();
      await tick();
      // Drain part 1's buffered prefix -> promoted head frees phantom 8 MiB reservation -> part 4 starts (32+16=48 MiB)!
      active.get(p1)!.enqueue(new Uint8Array(1));
      await reader.read();
      await tick();
      expect(started).toEqual([p0, p1, p2, p3, p4]);
    } finally {
      await reader.cancel();
    }
    expect(input.limiter.activeCount(key)).toBe(0);
  });

  it("evicts a genuinely crawling 115 lane (< 300 KB/s) and resumes cleanly at the exact unread byte", async () => {
    vi.useFakeTimers();
    const total = 17 * MiB;
    const ranges: string[] = [];
    const input = request(async (url, init) => {
      const [a, b] = range(init);
      ranges.push(`${url.includes("fresh") ? "fresh" : "old"}:${a}-${b}`);
      if (a < 9 * MiB || url.includes("fresh")) {
        return partial(a, b, total, new Uint8Array(b - a + 1).fill(9));
      }
      // 200 KB/s crawl (20 KB every 100ms)
      let offset = a;
      return partial(a, b, total, new ReadableStream<Uint8Array>({
        async pull(c) {
          await new Promise(resolve => setTimeout(resolve, 100));
          if (init.signal!.aborted) return;
          const n = Math.min(20_000, b - offset + 1);
          c.enqueue(new Uint8Array(n).fill(9));
          offset += n;
          if (offset > b) c.close();
        },
      }, { highWaterMark: 0 }));
    }, "pan115", "?c=2");
    input.resolveFreshLink.mockResolvedValue({ ...input.link, url: "https://cdn.example/fresh?c=2" });
    const response = await streamProxiedDownload({
      ...input, ticket: "crawl", rangeHeader: `bytes=${MiB}-`, chunkSizeBytes: 8 * MiB,
    });
    const result = response.arrayBuffer();
    await vi.advanceTimersByTimeAsync(15_000);
    const data = await result;
    expect(data.byteLength).toBe(total - MiB);
    expect(input.resolveFreshLink).toHaveBeenCalledTimes(1);
    expect(ranges.some(r => r.startsWith("fresh:"))).toBe(true);
    expect(input.limiter.activeCount(key)).toBe(0);
  });
});
