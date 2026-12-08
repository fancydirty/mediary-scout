import { describe, expect, it, vi } from "vitest";
import { MediarySyncHttpClient } from "../src/sync/index.js";

const write = { expectedRev: 1, deleted: false, hlc: "001800000000000-0000-local000", device: "local", ct: "A" };
function setup(response: Response) {
  const clone = vi.spyOn(response, "clone").mockImplementation(() => { throw new Error("Response.clone is not supported"); });
  const client = new MediarySyncHttpClient("https://sync.example", { vaultId: "example", authToken: "test-token" }, async () => response,
    { trustSizedControlResponses: response.body === null });
  return { clone, put: () => client.putRecord("lease", "opaque", write) };
}

describe("409 sync responses without cloning", () => {
  it("reads a real CAS conflict including a full ciphertext record", async () => {
    const conflict = { ok: false, conflict: { rev: 2, seq: 10, deleted: false, hlc: write.hlc, device: write.device, ct: "A".repeat(262_144) },
      serverTime: 1_800_000_000_000, incarnation: "vault-a" };
    const { clone, put } = setup(Response.json(conflict, { status: 409 }));
    await expect(put()).resolves.toEqual(conflict);
    expect(clone).not.toHaveBeenCalled();
  });

  it("reads coded errors exactly once even when native transport has no stream", async () => {
    const body = JSON.stringify({ error: "vault_reset" });
    const response = new Response(body, { status: 409, headers: { "Retry-After": "2", "Content-Length": String(body.length) } });
    Object.defineProperty(response, "body", { value: null });
    const read = vi.spyOn(response, "arrayBuffer");
    const { clone, put } = setup(response);
    await expect(put()).rejects.toMatchObject({ name: "SyncHttpError", code: "vault_reset", status: 409, retryAfter: "2" });
    expect(read).toHaveBeenCalledTimes(1);
    expect(clone).not.toHaveBeenCalled();
  });

  it.each([200, 500])("times out and cancels a stuck HTTP %s subtitle response when the transport ignores abort", async status => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const body = new ReadableStream({ start(writer) { writer.enqueue(Uint8Array.of(1, 2)); }, cancel });
      const client = new MediarySyncHttpClient("https://sync.example", { vaultId: "example", authToken: "test-token" }, async () => new Response(body, { status }));
      const checked = expect(client.getBlob("opaque")).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(60_000);
      await checked;
      expect(cancel).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("recognizes a coded header without needing a body and aborts oversized conflicts", async () => {
    const signalled = setup(new Response(null, { status: 409, headers: { "X-Mediary-Sync-Error": "vault_reset" } }));
    await expect(signalled.put()).rejects.toMatchObject({ code: "vault_reset", status: 409 });
    const cancel = vi.fn();
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(300_000)); }, cancel });
    const oversized = setup(new Response(stream, { status: 409 }));
    await expect(oversized.put()).rejects.toMatchObject({ status: 409 });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(oversized.clone).not.toHaveBeenCalled();
  });
});
