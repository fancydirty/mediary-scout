import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ProwlarrResourceProvider } from "../src/index.js";

function provider(results: unknown, calls?: { url?: string; apiKey?: string }) {
  return new ProwlarrResourceProvider({
    baseURL: "https://prowlarr.example/",
    apiKey: "KEY123",
    now: () => "2026-06-17T00:00:00.000Z",
    fetchJson: async (url, init) => {
      if (url.endsWith("/indexerstatus")) return [];
      if (calls) {
        calls.url = url;
        calls.apiKey = init.headers["X-Api-Key"] ?? "";
      }
      return results;
    },
  });
}

describe("ProwlarrResourceProvider", () => {
  it("maps a torrent release with infoHash into a magnet candidate", async () => {
    const calls: { url?: string; apiKey?: string } = {};
    const snap = await provider(
      [
        {
          title: "Some Movie 2024 2160p",
          protocol: "torrent",
          infoHash: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
          indexer: "1337x",
          seeders: 42,
          size: 1024,
          downloadUrl: "https://1337x.example/torrent/1?passkey=SECRET_TRACKER_TOKEN",
        },
      ],
      calls,
    ).search({ keyword: "Some Movie" });

    expect(calls.apiKey).toBe("KEY123");
    expect(calls.url).toBe("https://prowlarr.example/api/v1/search?query=Some+Movie&type=search&indexerIds=-2");
    expect(snap.provider).toBe("prowlarr");
    expect(snap.candidates).toHaveLength(1);
    const c = snap.candidates[0]!;
    expect(c.type).toBe("magnet");
    expect(c.source).toBe("1337x");
    expect(c.providerPayload.url).toBe("magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01");
    expect(c.providerPayload.infoHash).toBe("abcdef0123456789abcdef0123456789abcdef01");
    expect(c.providerPayload).not.toHaveProperty("downloadUrl");
    expect(JSON.stringify(snap)).not.toContain("SECRET_TRACKER_TOKEN");
    expect(snap.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
  });

  it("uses a magnet downloadUrl when infoHash is absent and back-fills the hash", async () => {
    const snap = await provider([
      {
        title: "Show S01E01 1080p",
        protocol: "torrent",
        downloadUrl: "magnet:?xt=urn:btih:DEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF&dn=x",
        indexer: "TPB",
      },
    ]).search({ keyword: "Show" });
    const c = snap.candidates[0]!;
    expect(c.providerPayload.url).toBe("magnet:?xt=urn:btih:deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    expect(c.providerPayload.infoHash).toBe("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
  });

  it("skips torrent releases that have neither infoHash nor a magnet downloadUrl", async () => {
    const snap = await provider([
      { title: "No Hash", protocol: "torrent", downloadUrl: "https://x.example/a.torrent", indexer: "X" },
    ]).search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(0);
  });

  it("distinguishes an unsupported usenet-only result from a healthy empty response", async () => {
    const snap = await provider([
      { title: "Usenet", protocol: "usenet", infoHash: "AA", indexer: "NZB" },
    ]).search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(0);
    expect(snap.sourceHealth).toMatchObject({ status: "skipped", reason: "no_magnet" });
    expect((await provider([]).search({ keyword: "x" })).sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
  });

  it("returns an unreachable snapshot when the request fails", async () => {
    const failing = new ProwlarrResourceProvider({
      baseURL: "https://prowlarr.example",
      apiKey: "K",
      now: () => "2026-06-17T00:00:00.000Z",
      fetchJson: async () => {
        throw new Error("HTTP 500");
      },
    });
    const snap = await failing.search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(0);
    expect(snap.provider).toBe("prowlarr");
    expect(snap.sourceHealth).toMatchObject({ status: "unreachable", unhealthySources: ["Prowlarr"] });
  });
});

describe("ProwlarrResourceProvider default transport", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );
    server = undefined;
  });

  it.each([
    { status: 500, body: "[]", expected: "unreachable", errorCode: "PROWLARR_UNREACHABLE" },
    { status: 401, body: "[]", expected: "unreachable", errorCode: "PROWLARR_AUTH_FAILED" },
    { status: 403, body: "[]", expected: "unreachable", errorCode: "PROWLARR_AUTH_FAILED" },
    { status: 200, body: "<html>", expected: "protocol_error", errorCode: "PROWLARR_BAD_RESPONSE" },
    { status: 200, body: "{}", expected: "protocol_error", errorCode: "PROWLARR_BAD_RESPONSE" },
    { status: 200, body: "[{}]", expected: "protocol_error", errorCode: "PROWLARR_BAD_RESPONSE" },
  ])("reports HTTP $status body $body as $expected", async ({ status, body, expected, errorCode }) => {
    server = createServer((_request, response) => { response.writeHead(status); response.end(body); });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const provider = new ProwlarrResourceProvider({ baseURL: `http://127.0.0.1:${port}`, apiKey: "K" });
    const snapshot = await provider.search({ keyword: "x" });
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth).toMatchObject({ status: expected, unhealthySources: ["Prowlarr"], errorCode });
  });

  it("uses the pinned socket with origin-bound auth, validates release records, and separates fault and empty snapshot IDs", async () => {
    const requests = vi.fn();
    server = createServer((request, response) => {
      requests(request.headers.host, request.headers["x-api-key"], request.method, request.url);
      response.end(requests.mock.calls.length === 1 ? "[{}]" : "[]");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const lookupImpl = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    const provider = new ProwlarrResourceProvider({ baseURL: `http://indexer.invalid:${port}/prowlarr`, apiKey: "key-test", lookupImpl });
    const input = { keyword: "A & B", workflowRunId: "run1" };
    const bad = await provider.search(input);
    const empty = await provider.search(input);
    expect(bad.sourceHealth?.errorCode).toBe("PROWLARR_BAD_RESPONSE");
    expect(empty.sourceHealth?.status).toBe("healthy");
    expect(empty.candidates).toEqual([]);
    expect(empty.id).not.toBe(bad.id);
    expect(lookupImpl).toHaveBeenCalledWith("indexer.invalid", { all: true });
    expect(lookupImpl).toHaveBeenCalledTimes(3);
    const search = "/prowlarr/api/v1/search?query=A+%26+B&type=search&indexerIds=-2";
    expect(requests.mock.calls).toEqual([search, search, "/prowlarr/api/v1/indexerstatus"].map(path =>
      [`indexer.invalid:${port}`, "key-test", "GET", path]));
  });

  it("returns an empty unhealthy snapshot instead of hanging when Prowlarr never responds", async () => {
    server = createServer(() => {
      // Accept the connection but intentionally never send headers or a body.
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const provider = new ProwlarrResourceProvider({
      baseURL: `http://127.0.0.1:${port}`,
      apiKey: "K",
      requestTimeoutMs: 200,
    });

    const startedAt = Date.now();
    const snapshot = await provider.search({ keyword: "timeout" });

    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth).toMatchObject({ status: "unreachable", unhealthySources: ["Prowlarr"] });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  }, 3_000);
});
