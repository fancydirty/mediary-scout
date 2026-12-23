import { afterEach, expect, it, vi } from "vitest";
import { checkoutTarget, PASS_PLANS, paymentConfirmed, watchPayment } from "./sync-payment";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("allows only a selected plan and an optional opaque fragment on a fixed sync origin", () => {
  for (const host of ["sync-test", "sync"]) {
    const base = "https://" + host + ".mediaryscout.app/checkout?plan=year";
    expect(checkoutTarget(base, "year")).toBe(true);
    expect(checkoutTarget(base + "#t=" + "a".repeat(43), "year")).toBe(true);
    expect(checkoutTarget(base, "month")).toBe(false);
    for (const url of [base + "&t=" + "a".repeat(43), base + "#t=short", base + "#t=" + "a".repeat(43) + "&email=x",
      base.replace("https:", "http:"), base.replace("app/", "app.test/"), base.replace("//", "//user@")]) {
      expect(checkoutTarget(url, "year")).toBe(false);
    }
  }
});

it("does not mistake an active but unchanged pass for a renewal", () => {
  expect(paymentConfirmed(0, null, 100)).toBe(false);
  expect(paymentConfirmed(0, 100, 100)).toBe(false);
  expect(paymentConfirmed(0, 101, 100)).toBe(true);
  expect(paymentConfirmed(200, 200, 100)).toBe(false);
  expect(paymentConfirmed(200, 199, 100)).toBe(false);
  expect(paymentConfirmed(200, 201, 100)).toBe(true);
});

it("backs off, checks immediately on return, and never resumes after dismissal during a request", async () => {
  vi.useFakeTimers();
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  const check = vi.fn(async () => {});
  const stop = watchPayment(check);
  for (const [i, ms] of [3000, 5000, 10000, 20000, 30000, 30000].entries()) {
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(check).toHaveBeenCalledTimes(i);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(i + 1);
  }
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(check).toHaveBeenCalledTimes(6);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(check).toHaveBeenCalledTimes(7);
  await vi.advanceTimersByTimeAsync(1);
  let resolve!: () => void;
  check.mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
  win.dispatchEvent(new Event("focus"));
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(check).toHaveBeenCalledTimes(8);
  stop();
  resolve();
  win.dispatchEvent(new Event("focus"));
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(60000);
  expect(check).toHaveBeenCalledTimes(8);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps shared plan definitions consistent with checkout amounts and durations", () => {
  expect(PASS_PLANS.year).toMatchObject({ priceYuan: 68, days: 365, monthlyEquivalentYuan: "5.7" });
  expect(PASS_PLANS.month).toMatchObject({ priceYuan: 10, days: 30, monthlyEquivalentYuan: null });
});

it("handles rejected and thrown checks without unhandled rejections, overlap, or post-dispose callbacks", async () => {
  vi.useFakeTimers();
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    let rejectFirst!: (reason: Error) => void;
    let rejectFinal!: (reason: Error) => void;
    const check = vi.fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => { throw new Error("sync boom"); })
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFinal = reject; }));
    const onError = vi.fn();
    const stop = watchPayment(check, onError);

    // 1. Async rejection while focused/visible events arrive must not overlap.
    await vi.advanceTimersByTimeAsync(3000);
    expect(check).toHaveBeenCalledTimes(1);
    win.dispatchEvent(new Event("focus"));
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(check).toHaveBeenCalledTimes(1);
    rejectFirst(new Error("network down"));
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);

    // 2. Retry follows backoff after rejection and handles synchronous throws.
    await vi.advanceTimersByTimeAsync(4999);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(2);

    // 3. Disposing while a rejecting check is in flight suppresses errors and stops polling.
    await vi.advanceTimersByTimeAsync(10000);
    expect(check).toHaveBeenCalledTimes(3);
    stop();
    rejectFinal(new Error("after stop"));
    await Promise.resolve();
    await Promise.resolve();
    win.dispatchEvent(new Event("focus"));
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60000);
    expect(check).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(unhandled).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
