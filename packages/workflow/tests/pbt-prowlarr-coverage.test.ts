import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ProwlarrResourceProvider } from "../src/index.js";

const baseURL = "http://127.0.0.1:9696/arr";
const apiKey = "local-test-only";
const input = { keyword: "A & B 中文 + 2023" };
const film = { protocol: "torrent", title: "样片", infoHash: "b".repeat(40), indexerId: 1 };

it("accepts a direct magnetUrl but never a download proxy, tracking parameters or conflicting hashes", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("magnetUrl", "downloadUrl"), fc.boolean(), async (field, conflict) => {
    const hash = "a".repeat(40);
    const releases = [
      { protocol: "torrent", title: "样片", [field]: "magnet:?xt=urn:btih:" + hash + "&tr=private-tracker",
        ...(conflict ? { infoHash: film.infoHash } : {}) },
      { protocol: "torrent", title: "无直链", magnetUrl: "https://example.invalid/private-tracker?apikey=" + apiKey },
    ];
    const snap = await new ProwlarrResourceProvider({ baseURL, apiKey, fetchJson: async url => url.endsWith("/indexerstatus") ? [] : releases }).search(input);
    expect(snap.candidates.map(c => c.providerPayload.url)).toEqual(conflict ? [] : ["magnet:?xt=urn:btih:" + hash]);
    expect(snap.searches?.[0]?.status).toBe(conflict ? "skipped" : "partial");
    expect(JSON.stringify(snap)).not.toContain("private-tracker");
  }));
});

it("asks for torrent indexers explicitly so a Prowlarr without any cannot claim a verified empty search", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), async (configured, found) => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const target = new URL(String(url));
      expect(new Headers(init?.headers).get("X-Api-Key")).toBe(apiKey);
      if (target.pathname === "/arr/api/v1/indexerstatus") return Response.json([]);
      expect(target.pathname).toBe("/arr/api/v1/search");
      expect(target.searchParams.get("query")).toBe(input.keyword);
      // Prowlarr 3.1 returns [] for an unscoped search on an empty instance.
      if (!configured && target.searchParams.get("indexerIds") === "-2") {
        return Response.json({ message: "No available indexers" }, { status: 400 });
      }
      return Response.json(configured && found ? [film] : []);
    });
    const snap = await new ProwlarrResourceProvider({ baseURL, apiKey, fetchImpl }).search(input);
    const request = new URL(String(fetchImpl.mock.calls[0]![0]));
    expect(request.searchParams.getAll("indexerIds")).toEqual(["-2"]);
    expect(snap.searches).toMatchObject([{ status: configured ? (found ? "found" : "empty") : "failed" }]);
    expect(snap.candidates).toHaveLength(configured && found ? 1 : 0);
    expect(JSON.stringify(snap)).not.toContain(apiKey);
  }), { numRuns: 12, examples: [[false, false], [true, false], [true, true]] });
});

it("only active torrent indexers in backoff make the search incomplete, preserving other results", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), async (found, blocked, enabled, torrent) => {
    const fetchImpl = vi.fn<typeof fetch>(async url => {
      switch (new URL(String(url)).pathname) {
        case "/arr/api/v1/search": return Response.json(found ? [film] : []);
        case "/arr/api/v1/indexerstatus": return Response.json([
          { indexerId: 2, disabledTill: new Date(Date.now() + (blocked ? 60_000 : -60_000)).toISOString() },
        ]);
        case "/arr/api/v1/indexer": return Response.json([
          { id: 1, protocol: "torrent", enable: true },
          { id: 2, protocol: torrent ? "torrent" : "usenet", enable: enabled, fields: [{ value: "private-field" }] },
        ]);
        default: return new Response(null, { status: 404 });
      }
    });
    const snap = await new ProwlarrResourceProvider({ baseURL, apiKey, fetchImpl }).search(input);
    const partial = blocked && enabled && torrent;
    expect(snap.searches).toMatchObject([{ status: partial ? "partial" : found ? "found" : "empty", count: Number(found) }]);
    expect(snap.candidates).toHaveLength(Number(found));
    expect(JSON.stringify(snap)).not.toContain("private-field");
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/indexer"))).toHaveLength(Number(blocked));
  }), { numRuns: 24, examples: [[true, true, true, true], [false, true, true, true], [false, false, true, true]] });
});

it("does not drop a good search result or certify completeness if the status reply is unavailable", async () => {
  for (const status of [Response.json({}), new Response(null, { status: 503 })]) {
    const fetchImpl = vi.fn<typeof fetch>(async url => String(url).endsWith("/indexerstatus") ? status : Response.json([film]));
    const snap = await new ProwlarrResourceProvider({ baseURL, apiKey, fetchImpl }).search(input);
    expect(snap.searches).toMatchObject([{ status: "partial", count: 1 }]);
    expect(snap.candidates.map(c => c.title)).toEqual(["样片"]);
  }
});

it("does not prefer a field over conflicting BTIH values inside a magnet", async () => {
  const magnetUrl = "magnet:?xt=urn:btih:" + film.infoHash + "&xt=urn:btih:" + "c".repeat(40);
  const result = await new ProwlarrResourceProvider({
    baseURL, apiKey, fetchJson: async url => url.endsWith("/indexerstatus") ? [] : [{ ...film, magnetUrl }],
  }).search(input);
  expect(result.candidates).toHaveLength(0);
  expect(result.searches?.[0]?.status).toBe("skipped");
});

it("preserves an outage at dispatch even if it expires during search or the live index only returns download URLs", async () => {
  let clock = 1_800_000_000_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  try {
    for (const useCustom of [false, true]) for (const rows of [[], [{ protocol: "torrent", title: "no hash" }], [film]]) {
      const disabledTill = new Date(clock + 100).toISOString();
      const load = (url: string) => {
        if (url.endsWith("/indexerstatus")) return [{ indexerId: 2, disabledTill }];
        if (url.endsWith("/indexer")) return [{ id: 2, protocol: "torrent", enable: true }];
        clock += 200;
        return rows;
      };
      const result = await new ProwlarrResourceProvider({ baseURL, apiKey,
        ...(useCustom ? { fetchJson: async (url: string) => load(url) }
          : { fetchImpl: async (url: RequestInfo | URL) => Response.json(load(String(url))) }),
      }).search(input);
      expect(result.searches).toMatchObject([{ status: "partial", reason: "upstream" }]);
      expect(result.candidates.length).toBe(rows[0] === film ? 1 : 0);
    }
  } finally { now.mockRestore(); }
});
