import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { channelSession, channelStatus } from "./companion-channels-section";

const wx = "/api/channels/wechat";
const tg = "/api/channels/telegram";
const ticket = { sessionId: "isolated", qrDataUrl: "data:image/png;base64,TEST" };
const calls: { path: string; method: string; signal: AbortSignal; body: unknown }[] = [];
function mock(reply: (path: string) => Promise<Response> | Response) {
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (!init.signal || init.signal.aborted) throw new Error("unscoped channel request");
    calls.push({ path, method: init.method!, signal: init.signal, body: init.body && JSON.parse(String(init.body)) });
    return reply(path);
  });
}

beforeEach(() => { calls.length = 0; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each(["wechat", "telegram"] as const)("scopes read, save, pause and disconnect to %s; cancels the entire dialog", async channel => {
  const client = channelSession(channel);
  mock(() => Response.json({ ok: true }));
  await client.read();
  if (channel === "telegram") {
    await client.submit({ action: "save", token: "example", apiRoot: "", enabled: true });
    await client.submit({ action: "approve_pairing", code: "EXAMPLE" });
    await client.submit({ action: "reject_pairing", code: "EXAMPLE" });
    await client.submit({ action: "remove_allowed", userId: "sample" });
  }
  await client.submit({ action: "toggle", enabled: false });
  await client.submit("disconnect");
  expect(calls[0]?.method).toBe("GET");
  expect(calls.at(-1)?.method).toBe("DELETE");
  expect(calls.every(c => c.path === (channel === "wechat" ? wx : tg))).toBe(true);
  const before = calls.length;
  client.close();
  await vi.advanceTimersByTimeAsync(120_000);
  await expect(client.read()).rejects.toThrow();
  expect(calls).toHaveLength(before);
  expect(calls.every(c => c.signal.aborted)).toBe(true);
});

it("R2.06 aborts the waiting timer with zero new polls over the next 120s at every scan state", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 9 }), fc.boolean(), async (ticks, scanned) => {
    calls.length = 0;
    mock(path => Response.json(path.endsWith("/start") ? ticket : { status: scanned ? "scaned" : "wait" }));
    const client = channelSession("wechat");
    const show = vi.fn();
    const scan = client.startScan(show).catch(err => err);
    await vi.advanceTimersByTimeAsync(ticks * 1200 + 300);
    const before = calls.length;
    expect(before).toBe(2 + ticks);
    expect(show.mock.lastCall?.[0].status).toBe(scanned ? "scaned" : "wait");
    client.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await scan).name).toBe("AbortError");
    expect(calls).toHaveLength(before);
    expect(calls.every(c => c.signal.aborted)).toBe(true);
  }), { numRuns: 18, seed: 20261226 });
});

it.each(["start", "poll"] as const)("ignores late %s responses, including an expiry that would restart the loop", async step => {
  let release!: (reply: Response) => void;
  const deferred = new Promise<Response>(resolve => { release = resolve; });
  mock(path => path.endsWith(step) ? deferred : Response.json(ticket));
  const client = channelSession("wechat");
  const show = vi.fn();
  const scan = client.startScan(show).catch(err => err);
  await vi.advanceTimersByTimeAsync(0);
  const before = calls.length;
  const renders = show.mock.calls.length;
  client.close();
  release(Response.json(step === "poll" ? { status: "expired" } : ticket));
  await vi.advanceTimersByTimeAsync(120_000);
  expect((await scan).name).toBe("AbortError");
  expect(calls).toHaveLength(before);
  expect(show).toHaveBeenCalledTimes(renders);
  expect(vi.getTimerCount()).toBe(0);
});

it("pauses for numeric verification, handles a rejected code, then reuses the same ticket exactly once", async () => {
  const statuses = ["need_verifycode", "verify_code_blocked", "scaned", "confirmed"];
  mock(path => Response.json(path.endsWith("start") ? ticket : { status: statuses.shift() }));
  const client = channelSession("wechat");
  const show = vi.fn();
  expect(await client.startScan(show)).toBeNull();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(calls).toHaveLength(2);
  expect(await client.startScan(show, show.mock.lastCall![0], "111")).toBeNull();
  expect(show.mock.lastCall?.[0].status).toBe("verify_code_blocked");
  const confirmed = client.startScan(show, show.mock.lastCall![0], "222");
  await vi.advanceTimersByTimeAsync(1200);
  expect(await confirmed).toContain("已绑定");
  expect(calls.slice(1).map(c => c.body)).toEqual([undefined, "111", "222", undefined].map(verifyCode =>
    ({ sessionId: ticket.sessionId, ...(verifyCode && { verifyCode }) })));
  client.close();
});

it("bounds expired QR refresh, rejects failure receipts and lets an offline dialog retry", async () => {
  const client = channelSession("wechat");
  mock(path => Response.json(path.endsWith("start") ? ticket : { status: "expired" }));
  await expect(client.startScan(vi.fn())).rejects.toThrow("多次过期");
  expect(calls.filter(c => c.path.endsWith("start"))).toHaveLength(4);
  mock(() => { throw new TypeError("offline"); });
  await expect(client.read()).rejects.toThrow();
  mock(() => Response.json({ ok: false }));
  await expect(client.submit("disconnect")).rejects.toThrow("回执");
  mock(() => Response.json({ bound: false }));
  expect(await client.read()).toEqual({ bound: false });
  client.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("labels Telegram token failures, conflicts and paused polling independently", () => {
  const tg = { configured: true, enabled: true, apiRoot: "", allowFrom: [], pendingPairings: [] };
  expect(channelStatus({ ...tg, status: { state: "conflict_409" } })).toContain("冲突");
  expect(channelStatus({ ...tg, status: { state: "auth_error" } })).toContain("令牌无效");
  expect(channelStatus({ ...tg, status: { state: "stopped" } })).toBe("已暂停");
});
