import { expect, it, vi } from "vitest";
import { readResponseBytes } from "../src/web-response.js";

const sized = (length: number, arrayBuffer = vi.fn(async () => new ArrayBuffer(length))) => ({
  headers: new Headers({ "content-length": String(length) }), arrayBuffer,
});

it("does not start a buffered control read after abort", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled");
  controller.abort(reason);
  const response = sized(2);
  await expect(readResponseBytes(response, 2, { allowSizedControl: true, signal: controller.signal })).rejects.toBe(reason);
  expect(response.arrayBuffer).not.toHaveBeenCalled();
});

it("bounds an abort-ignoring control read and unregisters its listener", async () => {
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  const response = sized(2, vi.fn(async () => new Promise<ArrayBuffer>(() => undefined)));
  const promise = readResponseBytes(response, 2, { allowSizedControl: true, signal: controller.signal });
  const reason = new Error("cancelled");
  controller.abort(reason);
  const outcome = promise.catch((error: unknown) => error);
  // An abort-ignoring mutation must fail promptly without a test timeout.
  const nextTurn = new Promise(resolve => setImmediate(resolve, "still reading"));
  expect(await Promise.race([outcome, nextTurn])).toBe(reason);
  expect(remove).toHaveBeenCalledOnce();
});

it("distinguishes a truncated control transfer from one exceeding the byte ceiling", async () => {
  await expect(readResponseBytes(sized(3, vi.fn(async () => new ArrayBuffer(2))), 3, { allowSizedControl: true }))
    .rejects.toThrow("Response body length did not match declared Content-Length");
  await expect(readResponseBytes(sized(3, vi.fn(async () => new ArrayBuffer(4))), 3, { allowSizedControl: true })).rejects.toThrow(RangeError);
  await expect(readResponseBytes(sized(3), 3, { allowSizedControl: true })).resolves.toEqual(new Uint8Array(3));
});
