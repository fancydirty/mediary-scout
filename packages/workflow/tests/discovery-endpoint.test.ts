import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  DISCOVERY_LIMITS,
  fetchDiscoveryJson,
  isRetiredDiscoveryBaseUrl,
  normalizeDiscoveryBaseUrl,
  probeConnectorManifest,
  validateAndResolveDiscoveryEndpoint,
  type DiscoveryLookup,
} from "../src/discovery-endpoint.js";

const manifest = {
  protocol: "mediary-connector", protocolVersion: 1, id: "dock_1", name: "家庭索引", version: "1.2.3-rc.1",
  capabilities: { media: ["115", "magnet"], subtitles: "text-v1" },
};
const dns = (address: string, family = 4): DiscoveryLookup => async () => [{ address, family }];

function json(data: unknown): Response {
  return Response.json(data);
}

describe("retired discovery address", () => {
  it.each(["https://so.252035.xyz", " HTTP://SO.252035.XYZ.:8787/connector/ "])("recognizes %s by hostname", (url) => {
    expect(isRetiredDiscoveryBaseUrl(url)).toBe(true);
  });

  it.each(["", "so.252035.xyz", "https://example.com/so.252035.xyz", "https://so.252035.xyz.example.com"])("does not match %s", (url) => {
    expect(isRetiredDiscoveryBaseUrl(url)).toBe(false);
  });
});

describe("Mediary Connector endpoint transport", () => {
  it("normalizes a prefixed base URL and probes the fixed manifest route with LAN auth", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json(manifest));
    const lookupImpl = vi.fn(dns("172.20.0.4"));
    expect(await probeConnectorManifest("HTTP://CONNECTOR:8787/v1///", { fetchImpl, lookupImpl, bearerToken: "key" })).toEqual({
      ok: true, origin: "http://connector:8787", normalizedBaseUrl: "http://connector:8787/v1", manifest,
    });
    expect(lookupImpl).toHaveBeenCalledWith("connector", { all: true });
    expect(fetchImpl).toHaveBeenCalledWith("http://connector:8787/v1/manifest.json", expect.objectContaining({
      method: "GET", redirect: "manual", headers: expect.objectContaining({ Authorization: "Bearer key" }),
    }));
  });

  it.each([
    "file:///manifest.json", "https://user:pass@example.com", "https://@example.com", "https://example.com?",
    "https://example.com#", "http://example.com\\test", "http://example.com/a/../b", "http://example.com/%2e./x",
    "http://example.com/a/%2E/x", "http://example.com/a\n/b", "http://example.com/%0a", "http:///example.com",
  ])("rejects ambiguous or unsafe URL %s", async (url) => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(() => normalizeDiscoveryBaseUrl(url)).toThrow();
    expect(await probeConnectorManifest(url, { fetchImpl })).toMatchObject({ ok: false, reason: "invalid_url" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    "0.0.0.0", "169.254.1.2", "169.254.169.254", "100.100.100.200", "224.0.0.1", "198.18.0.1",
    "[::]", "[fd00:ec2::254]", "[fe80::1]", "[ff02::1]", "[::ffff:a9fe:a9fe]",
  ])("blocks disallowed address %s without contacting it", async (ip) => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await probeConnectorManifest(`http://${ip}`, { fetchImpl })).toMatchObject({ ok: false, reason: "ssrf_blocked" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["127.0.0.1", "[::1]", "10.0.0.7", "172.16.0.4", "192.168.1.40", "100.64.0.42", "[fdab::9]"])("permits local address %s", async (ip) => {
    expect((await validateAndResolveDiscoveryEndpoint(`http://${ip}:35101`)).privateNetwork).toBe(true);
  });

  it("rejects mixed DNS answers or any blocked answer before transport", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    for (const second of ["192.168.0.5", "169.254.1.1"]) {
      const lookupImpl: DiscoveryLookup = async () => [{ address: "93.184.216.34", family: 4 }, { address: second, family: 4 }];
      expect(await probeConnectorManifest("https://discovery.example", { fetchImpl, lookupImpl })).toMatchObject({ ok: false, reason: "ssrf_blocked" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["http://public.example", "http://public.example", "93.184.216.34", undefined],
    ["https://public.example", "https://public.example", "93.184.216.34", "Bearer secret"],
    ["https://public.example:8443", "https://public.example", "93.184.216.34", undefined],
    ["http://connector.example", "http://other.example", "192.168.1.3", undefined],
    ["http://connector.example", "http://connector.example", "192.168.1.3", "Bearer secret"],
  ])("binds auth to origin and safe scheme: %s bound to %s", async (destination, expectedOrigin, address, authorization) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json(manifest));
    await fetchDiscoveryJson(`${destination}/manifest.json`, {
      ...DISCOVERY_LIMITS.manifest, expectedOrigin, bearerToken: "secret", fetchImpl, lookupImpl: dns(address),
    });
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe(authorization ?? null);
  });

  it("rejects a loopback manifest on Mediary's own listening port", async () => {
    vi.stubEnv("PORT", "3800");
    try {
      const fetchImpl = vi.fn<typeof fetch>(async () => json(manifest));
      const lookupImpl = dns("127.0.0.1");
      expect(await probeConnectorManifest("http://local-alias:3800", { fetchImpl, lookupImpl })).toMatchObject({ ok: false, reason: "ssrf_blocked" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await probeConnectorManifest("http://local-alias:3801", { fetchImpl, lookupImpl })).toMatchObject({ ok: true });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    [() => new Response(null, { status: 302, headers: { Location: "http://localhost/other" } }), "http_error"],
    [() => new Response(null, { status: 401 }), "auth_failed"],
    [() => new Response(null, { status: 500 }), "http_error"],
    [() => new Response("<html/>"), "invalid_manifest"],
    [() => json({ ...manifest, protocolVersion: 2 }), "invalid_manifest"],
  ] as const)("classifies unsuccessful manifest replies (#%#)", async (reply, reason) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => reply());
    expect(await probeConnectorManifest("http://127.0.0.1", { fetchImpl })).toMatchObject({ ok: false, reason });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("stops a chunked body at the byte cap before decoding JSON", async () => {
    const cancel = vi.fn();
    const start = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(Buffer.alloc(12 * 1024, 65));
      controller.enqueue(Buffer.alloc(5 * 1024, 66));
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({ start, cancel })));
    expect(await probeConnectorManifest("http://127.0.0.1", { fetchImpl })).toMatchObject({ ok: false, reason: "invalid_manifest", message: expect.stringContaining("byte limit") });
    expect(cancel).toHaveBeenCalledOnce();
    const oversizedRequest = fetchDiscoveryJson("http://127.0.0.1/search", {
      ...DISCOVERY_LIMITS.mediaSearch, fetchImpl, body: { keyword: "x".repeat(4096) },
    });
    await expect(oversizedRequest).rejects.toMatchObject({ reason: "request_too_large" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("enforces the deadline even when DNS resolution stalls", async () => {
    const lookupImpl: DiscoveryLookup = () => new Promise(() => {});
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(fetchDiscoveryJson("http://connector.invalid/manifest.json", { maxBytes: 1024, timeoutMs: 25, lookupImpl, fetchImpl }))
      .rejects.toMatchObject({ reason: "unreachable" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the validated IP on a real socket, preserves Host, and re-resolves before every request", async () => {
    const host = vi.fn();
    const server = createServer((req, res) => {
      host(req.headers.host, req.url, req.headers.authorization);
      if (req.url === "/large") {
        res.write("x".repeat(900));
        res.end("x".repeat(900));
      } else if (req.url === "/redirect") {
        res.writeHead(307, { Location: "/v1/manifest.json" });
        res.end();
      } else {
        res.end(JSON.stringify(manifest));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const origin = `http://connector.invalid:${port}`;
      const lookupImpl = vi.fn(dns("127.0.0.1"))
        .mockResolvedValueOnce([{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }])
        .mockImplementationOnce(dns("169.254.169.254"));
      expect(await probeConnectorManifest(`${origin}/v1`, { lookupImpl, bearerToken: "local" })).toMatchObject({ ok: true });
      expect(host).toHaveBeenCalledWith(`connector.invalid:${port}`, "/v1/manifest.json", "Bearer local");
      expect(await probeConnectorManifest(`${origin}/v1`, { lookupImpl })).toMatchObject({ ok: false, reason: "ssrf_blocked" });
      await expect(fetchDiscoveryJson(`${origin}/redirect`, { lookupImpl, maxBytes: 1024, timeoutMs: 1000 })).rejects.toMatchObject({ reason: "redirect" });
      await expect(fetchDiscoveryJson(`${origin}/large`, { lookupImpl, maxBytes: 1024, timeoutMs: 1000 })).rejects.toMatchObject({ reason: "body_too_large" });
      expect(lookupImpl).toHaveBeenCalledTimes(4);
      expect(host).toHaveBeenCalledTimes(3);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
