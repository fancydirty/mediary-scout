import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DriveDownloadLinkCache, type ConnectedStorage } from "@media-track/workflow";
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
    expect(starts).toEqual([0, total - 65536, 32 * MiB, 34 * MiB]);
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
      expect(calls).toEqual(Array.from({ length: width }, (_, i) => [(1 + 2 * i) * MiB, (3 + 2 * i) * MiB - 1]));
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
      if (url.includes("fresh")) return partial(a, b, total, new Uint8Array(b - a + 1).fill(7));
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
    expect(calls).toEqual([1, offset]);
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

  it("shares the 24 MiB read-ahead budget across competing files and restores it after cancel", async () => {
    const limiter = new UpstreamConcurrencyLimiter();
    const counts = [0, 0, 0];
    const open = async (id: number) => {
      const input = request(async (_, init) => {
        const [a, b] = range(init);
        counts[id] = counts[id]! + 1;
        return partial(a, b, 64 * MiB, a === 1 ? new ReadableStream() : new Uint8Array(b - a + 1));
      });
      const response = await streamProxiedDownload({ ...input, limiter, fileId: String(id), rangeHeader: "bytes=1-", chunkSizeBytes: 2 * MiB });
      await tick();
      return response;
    };
    const first = await open(0);
    const second = await open(1);
    try { expect(counts).toEqual([8, 6, 0]); }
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
        ranges.push(`${a}-${b}`);
        return new Response(null, { status: 302, headers: { location: "https://cdn.example/media" + (a ? "" : "?c=1") } });
      }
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
});
