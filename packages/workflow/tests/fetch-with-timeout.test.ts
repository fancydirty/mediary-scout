import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout, withResponseBodyTimeout } from "../src/fetch-with-timeout.js";

const never = () => new Promise<never>(() => undefined);
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("portable request deadline", () => {
  it("rejects with TimeoutError before headers without either static AbortSignal helper", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => { throw new Error("not implemented"); });
    vi.spyOn(AbortSignal, "any").mockImplementation(() => { throw new Error("not implemented"); });
    vi.stubGlobal("fetch", never);
    const error = expect(fetchWithTimeout("https://drive.example", {}, 10)).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(10);
    await error;
  });

  it("keeps the deadline through a body read even when a native adapter never rejects on abort", async () => {
    vi.useFakeTimers();
    const body = new Response(new ReadableStream({ start() { /* never closes */ } }));
    const transport = vi.fn(async () => body);
    const error = expect(withResponseBodyTimeout("https://drive.example", {}, 10, res => res.text(), transport)).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(10);
    await error;
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("cancels an unlocked stream even when the reader ignores abort forever", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const read = vi.fn(never);
    const transport = async () => new Response(new ReadableStream({ cancel }));
    const error = expect(withResponseBodyTimeout("https://drive.example", {}, 10, read, transport)).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(10);
    await error;
    expect(read).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("keeps the fallback text read bounded after a non-consuming formData error", async () => {
    vi.useFakeTimers();
    const native = new Response(new ReadableStream(), { headers: { "Content-Type": "text/plain" } });
    // Some adapters reject before taking the lock; Node versions differ.
    Object.defineProperty(native, "formData", { configurable: true, value: () => { throw new TypeError("unsupported Content-Type"); } });
    vi.stubGlobal("fetch", async () => native);
    const response = await fetchWithTimeout("https://drive.example", {}, 10);
    await expect(response.formData()).rejects.toBeInstanceOf(TypeError);
    expect(native.bodyUsed).toBe(false);
    const errors = Promise.allSettled([response.text()]);
    await vi.advanceTimersByTimeAsync(10);
    expect(await Promise.race([errors, Promise.resolve("still reading")])).toEqual([
      { status: "rejected", reason: expect.objectContaining({ name: "TimeoutError" }) },
    ]);
  });

  it("cancels a late native fetch response after the header deadline", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    vi.stubGlobal("fetch", () => new Promise<Response>(resolve => {
      setTimeout(() => resolve(new Response(new ReadableStream({ cancel }))), 20);
    }));
    const error = expect(fetchWithTimeout("https://drive.example", {}, 10)).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(20);
    await error;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("returns TimeoutError for a real fetch body stalled after the headers", async () => {
    const server = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/plain" }); res.write("partial"); });
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing local test server");
      const res = await fetchWithTimeout(`http://127.0.0.1:${address.port}`, {}, 1000);
      expect(res.status).toBe(200);
      await expect(res.text()).rejects.toMatchObject({ name: "TimeoutError" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it("preserves an external abort reason after headers and drops its listener", async () => {
    const parent = new AbortController();
    const removed = vi.spyOn(parent.signal, "removeEventListener");
    const reason = Object.assign(new Error("player closed"), { name: "AbortError" });
    vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ start() {} })));
    const res = await fetchWithTimeout("https://drive.example", { signal: parent.signal }, 5000);
    const error = expect(res.text()).rejects.toBe(reason);
    parent.abort(reason);
    await error;
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("locks a buffered reader immediately and keeps the first of two concurrent reads bounded", async () => {
    vi.useFakeTimers();
    const native = new Response(new ReadableStream({ start() {} }));
    vi.stubGlobal("fetch", async () => native);
    const response = await fetchWithTimeout("https://drive.example", {}, 10);
    const before = expect(response.text()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(response.body?.locked).toBe(true);
    await expect(response.text()).rejects.toBeInstanceOf(TypeError);
    await vi.advanceTimersByTimeAsync(10);
    await before;
  });

  it("cancels late and unread bodies without overriding the request or reader error", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const read = vi.fn(async () => "must not be read");
    const late = () => new Promise<Response>(resolve => {
      setTimeout(() => resolve(new Response(new ReadableStream({ cancel }))), 20);
    });
    const timed = expect(withResponseBodyTimeout("https://drive.example", {}, 10, read, late)).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(20);
    await timed;
    expect(read).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    const badStatus = async () => new Response(new ReadableStream({ cancel }), { status: 503 });
    await expect(withResponseBodyTimeout("https://drive.example", {}, 10, async () => { throw new Error("bad response"); }, badStatus))
      .rejects.toThrow("bad response");
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("cleans up on success and skips requests with an already aborted parent", async () => {
    const parent = new AbortController();
    const remove = vi.spyOn(parent.signal, "removeEventListener");
    const transport = vi.fn(async () => new Response("done"));
    const run = () => withResponseBodyTimeout("https://drive.example", { signal: parent.signal }, 1000, res => res.text(), transport);
    await expect(run()).resolves.toBe("done");
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    parent.abort(new Error("cancelled"));
    await expect(run()).rejects.toThrow("cancelled");
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
