import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import fc from "fast-check";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as accountId, InMemoryWorkflowRepository, sourceManifest, type ConnectorQuery, type JsonSourceDefinition,
} from "@media-track/workflow";
import {
  addOrUpdateConnector, CONNECTOR_REGISTRY_KEY, listConnectorsForUi, recordConnectorSearchHealth, reprobeConnector, resetConnectorProbeRateLimitForTests,
} from "./connector-registry";
import { getAccountScopedSettings, getWorkerResourceProvider } from "./workflow-runtime";

vi.mock("server-only", () => ({}));
const baseUrl = "http://127.0.0.1:9888";
const probe = { fetchImpl: async () => Response.json({
  protocol: "mediary-connector", protocolVersion: 1, name: "Library", version: "1.0.2",
  capabilities: { media: ["quark"], subtitles: "text-v1" },
}) };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); resetConnectorProbeRateLimitForTests(); });

async function fixture() {
  resetConnectorProbeRateLimitForTests();
  const repo = new InMemoryWorkflowRepository();
  const result = await addOrUpdateConnector(repo, accountId, { baseUrl, bearerToken: "fixture" }, probe);
  if (!result.ok) throw new Error(result.message);
  return { repo, id: result.item.id, rev: result.item.rev };
}

it("a successful manifest refresh cannot erase the last real media query", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("fault", "degraded") as fc.Arbitrary<"fault" | "degraded">, fc.integer({ min: 1, max: 4 }), async (status, repeats) => {
    const { repo, id, rev } = await fixture();
    await recordConnectorSearchHealth(repo, accountId, id, rev, status, "timeout");
    const before = (await listConnectorsForUi(repo, accountId))[0]!.lastHealth;
    for (let count = 0; count < repeats; count++) {
      const result = await reprobeConnector(repo, accountId, id, probe);
      expect(result).toMatchObject({ ok: true, item: { rev, lastHealth: before } });
    }
  }), { numRuns: 10 });
});

it("a read-only query cannot repair or write registry health when a credential is unavailable", async () => {
  vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "connector");
  await fc.assert(fc.asyncProperty(fc.constantFrom("", "broken", '{"v":1,"token":"other","origin":"https://other.example"}'), async value => {
    const { repo, id } = await fixture();
    await repo.setAccountSetting(accountId, "discovery:v1:secret:" + id, value);
    const writes = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
    const provider = await getWorkerResourceProvider(getAccountScopedSettings(accountId, repo), "quark", accountId, repo, { readOnly: true });
    const snapshot = await provider.search({ keyword: "test" });
    expect(writes).not.toHaveBeenCalled();
    expect(snapshot.sourceHealth).toMatchObject({ errorCode: "CONNECTOR_AUTH" });
    expect(snapshot.candidates).toEqual([]);
  }), { numRuns: 6 });
});

const episode = { keyword: "Series", mediaContext: { tmdbId: 1396, mediaType: "tv" as const, season: 1 } };

async function identityFixture() {
  vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "connector");
  for (const key of ["PROWLARR_API_KEY", "PROWLARR_BASE_URL", "TMDB_READ_TOKEN"]) vi.stubEnv(key, undefined);
  const bodies: unknown[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8").on("data", part => { raw += part; }).on("end", () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      res.setHeader("content-type", "application/json");
      const hit = { kind: "magnet", title: "Series S01", infoHash: "c".repeat(40) };
      if (req.url === "/index") res.end(JSON.stringify(body.imdb ? [hit] : []));
      else res.end(JSON.stringify({ status: "ok", results: body.mediaContext?.imdbId && body.channels.includes("magnet") ? [hit] : [] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const repo = new InMemoryWorkflowRepository();
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const add = await addOrUpdateConnector(repo, accountId, { baseUrl: url }, { fetchImpl: async () => Response.json({
    protocol: "mediary-connector", protocolVersion: 1, name: "Library", version: "1.0.0",
    capabilities: { media: ["115", "magnet", "quark"], subtitles: "none" },
  }) });
  if (!add.ok) throw new Error(add.message);
  const scoped = getAccountScopedSettings(accountId, repo);
  const read = (drive: string) => getWorkerResourceProvider(scoped, drive, accountId, repo, { readOnly: true });
  const tmdb = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ imdb_id: "tt0903747" }));
  const writes = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
  return { read, repo, item: add.item, bodies, tmdb, writes };
}

it("Cue supplies optional IMDb identity to eligible magnet connectors", async () => {
  const { read, bodies, tmdb, writes } = await identityFixture();
  const provider = await read("pan115");
  await fc.assert(fc.asyncProperty(fc.constantFrom(...(["tv", "anime", "movie"] as const)),
    fc.integer({ min: 1, max: 999999 }), async (mediaType, tmdbId) => {
      tmdb.mockClear();
      const mediaContext = { mediaType, tmdbId, ...(mediaType === "movie" ? {} : { season: 1 }) };
      const result = await provider.search({ keyword: "Series", mediaContext });
      expect(result.candidates).toHaveLength(1);
      expect(tmdb).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`/${mediaType === "movie" ? "movie" : "tv"}/${tmdbId}/external_ids`), expect.anything());
      expect(bodies.at(-1)).toEqual({ keyword: "Series", channels: ["115", "magnet"], mediaContext: { ...mediaContext, imdbId: "tt0903747" } });
      expect(mediaContext).not.toHaveProperty("imdbId");
    }), { numRuns: 12 });
  tmdb.mockResolvedValueOnce(Response.json({ imdb_id: "invalid" }));
  await provider.search(episode);
  expect(bodies.at(-1)).toEqual({ ...episode, channels: ["115", "magnet"] });
  expect(writes).not.toHaveBeenCalled();
});

it("does not look up IMDb outside the selected channel, configured scope, or supported context", async () => {
  const { read, repo, item: original, bodies, tmdb, writes } = await identityFixture();
  const provider = await read("pan115");
  await provider.search({ keyword: "Series" });
  await provider.search({ ...episode, mediaContext: { ...episode.mediaContext, imdbId: "tt1234567" } });
  expect(bodies.at(-1)).toMatchObject({ mediaContext: { imdbId: "tt1234567" } });
  await (await read("quark")).search(episode);
  expect(bodies.at(-1)).toEqual({ ...episode, channels: ["quark"] });
  const configured = async (mediaQuery: ConnectorQuery, enabled = true, mediaScope = ["115", "magnet"]) => {
    const { manifest } = original;
    const item = { ...original, enabled, mediaScope, manifest: { ...manifest, capabilities: { ...manifest.capabilities, mediaQuery } } };
    await repo.setAccountSetting(accountId, CONNECTOR_REGISTRY_KEY, JSON.stringify({ v: 1, rev: 2, items: [item] }));
    return (await read("pan115")).search(episode);
  };
  await configured({}, true, ["115"]);
  expect(bodies.at(-1)).toEqual({ ...episode, channels: ["115"] });
  expect((await configured({}, false)).provider).toBe("unconfigured");
  expect((await configured({ types: ["movie"] })).sourceHealth?.status).toBe("skipped");
  expect((await configured({ requires: ["imdbId", "year"] })).sourceHealth?.status).toBe("skipped");
  expect(tmdb).not.toHaveBeenCalled();
  await configured({ requires: ["imdbId"] }, true, ["115"]);
  expect(bodies.at(-1)).toEqual({ ...episode, channels: ["115"], mediaContext: { ...episode.mediaContext, imdbId: "tt0903747" } });
  expect(tmdb).toHaveBeenCalledTimes(1);
  expect(writes).not.toHaveBeenCalled();
});

it.each([false, true])("only looks up optional IMDb for an explicit JSON field mapping (mapped = %s)", async mapped => {
  const { read, repo, item: original, bodies, tmdb, writes } = await identityFixture();
  const definition: JsonSourceDefinition = {
    protocol: "mediary-source", schemaVersion: 1, id: "index", name: "Index", version: "1.0.0",
    channels: ["magnet"], auth: "none",
    request: { method: "POST", path: "/index", fields: { keyword: "q", ...(mapped ? { imdbId: "imdb" } : {}) } },
    response: { results: "$", fields: { title: "title", infoHash: "infoHash" } },
  };
  const item = { ...original, definition, manifest: sourceManifest(definition) };
  await repo.setAccountSetting(accountId, CONNECTOR_REGISTRY_KEY, JSON.stringify({ v: 1, rev: 3, items: [item] }));
  const result = await (await read("pan115")).search(episode);
  expect(bodies.at(-1)).toEqual(mapped ? { q: "Series", imdb: "tt0903747" } : { q: "Series" });
  expect(result.candidates).toHaveLength(mapped ? 1 : 0);
  expect(tmdb).toHaveBeenCalledTimes(mapped ? 1 : 0);
  expect(writes).not.toHaveBeenCalled();
});
