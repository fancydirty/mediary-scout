import { expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  ExternalConnectorProvider, JsonSourceDefinitionSchema, parseSourcePackage, sourceManifest, type JsonSourceDefinition,
} from "../src/index.js";

const source = {
  protocol: "mediary-source", schemaVersion: 1, id: "local_archive", version: "1.0.0", name: "本地索引",
  channels: ["quark"], auth: "x-api-key",
  request: { method: "GET", path: "/v1/entries", fields: { keyword: "q", season: "s", episode: "ep", channels: "drives" } },
  response: { results: "data.list", success: { path: "code", equals: 0 }, total: "data.total",
    fields: { title: "subject.name", url: "share", sizeBytes: "bytes" } },
  samples: [
    { expect: "found", response: { code: 0, data: { list: [{ subject: { name: "$title" }, share: "$share:quark", bytes: 8 }], total: 1 } } },
    { expect: "empty", response: { code: 0, data: { list: [], total: 0 } } },
    { expect: "failed", response: { code: 500, data: { list: [], total: 0 } } },
  ],
};
const hit = { subject: { name: "A title" }, share: "https://pan.quark.cn/s/Fixture", bytes: 123 };
function service(definition: JsonSourceDefinition, fetchImpl: typeof fetch) {
  return new ExternalConnectorProvider({ baseUrl: "http://127.0.0.1:8181/prefix", connectorId: "installed", revision: 1,
    bearerToken: "fixture-key", channels: definition.channels, definition, fetchImpl });
}

it("binds each request field as data under a fixed path and uses only the selected header for credentials", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("GET", "POST"), fc.string({ minLength: 1, maxLength: 45 }).filter(s => s.trim() === s && !!s),
    fc.integer({ min: 1, max: 200 }), async (method, keyword, episode) => {
      const def = JsonSourceDefinitionSchema.parse({ ...source, request: { ...source.request, method } });
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ code: 0, data: { list: [hit], total: 1 } }));
      const result = await service(def, fetchImpl).search({ keyword, mediaContext: { tmdbId: 53, mediaType: "tv", season: 2 }, episode });
      expect(result.sourceHealth?.status).toBe("healthy");
      expect(fetchImpl).toHaveBeenCalledOnce();
      const [path, init] = fetchImpl.mock.calls[0]!;
      const url = new URL(String(path));
      expect(url.origin + url.pathname).toBe("http://127.0.0.1:8181/prefix/v1/entries");
      expect(init?.method).toBe(method);
      const headers = new Headers(init?.headers);
      expect(headers.get("x-api-key")).toBe("fixture-key");
      expect(headers.has("authorization")).toBe(false);
      if (method === "GET") expect(Object.fromEntries(url.searchParams)).toEqual({ q: keyword, s: "2", ep: String(episode), drives: "quark" });
      else expect(JSON.parse(String(init?.body))).toEqual({ q: keyword, s: 2, ep: episode, drives: ["quark"] });
      expect(result.candidates).toMatchObject([{ type: "quark", title: "A title", providerPayload: { url: hit.share, sizeBytes: 123 } }]);
      expect(JSON.stringify(result)).not.toContain("fixture-key");
    }), { examples: [["POST", "片名 & /? # + % 😁", 13], ["GET", "片名 & /? # + % 😁", 13]], numRuns: 22 });
});

it("distinguishes false success, changed fields, incomplete and real empty responses", async () => {
  const def = JsonSourceDefinitionSchema.parse(source);
  for (const [reply, expected] of [
    [{ code: 10, data: { list: [], total: 0 } }, "failed"], [{ data: { list: [], total: 0 } }, "failed"],
    [{ code: 0, data: { list: [], total: 0 } }, "empty"], [{ code: 0, data: { renamed: [], total: 0 } }, "failed"],
    [{ code: 0, data: { list: [null, hit], total: 2 } }, "partial"], [{ code: 0, data: { list: [{ share: hit.share }], total: 1 } }, "failed"],
    [{ code: 0, data: { list: [hit], total: 4 } }, "partial"], [{ code: 0, data: { list: [], total: 4 } }, "partial"],
    [{ code: 0, data: { list: [hit] } }, "failed"], [{ code: 0, data: { list: [hit], total: 0 } }, "failed"],
  ] as const) {
    const snapshot = await service(def, async () => Response.json(reply)).search({ keyword: "Film" });
    expect(snapshot.searches?.[0]?.status).toBe(expected);
  }
});

it("refuses programs, addresses, secrets, ambiguous mappings and unbounded selectors in portable definitions", () => {
  const invalid = [
    { script: "execute" }, { endpoint: "http://127.0.0.1" }, { apiKey: "fixture" }, { schemaVersion: 2 },
    { auth: "query" }, { channels: ["quark", "115"] }, { channels: ["magnet"] },
    { requires: ["imdbId"] }, { id: "foo.bar" }, { name: " " }, { version: "1.1" },
    { request: { ...source.request, fields: { keyword: "q", year: "q" } } },
    { request: { ...source.request, headers: { authorization: "private" } } },
    ...["/../path", "/%2e%2e/get", "//host", "/x#y", "/x?key=1", "https://source.test", "/a\\b", "/${value}"].map(path =>
      ({ request: { ...source.request, path } })),
    ...["constructor.x", "a.__proto__.b", "a[0]", "a.*", "a..b", "a.".repeat(30)].map(results =>
      ({ response: { ...source.response, results } })),
    { samples: [{ expect: "empty", response: { code: 0, data: { list: [], total: 0 }, credential: "not-portable" } }] },
  ];
  for (const patch of invalid) expect(JsonSourceDefinitionSchema.safeParse({ ...source, ...patch }).success, JSON.stringify(patch)).toBe(false);
  expect(sourceManifest(JsonSourceDefinitionSchema.parse(source))).toMatchObject({ name: source.name, capabilities: {
    media: ["quark"], mediaQuery: { episode: true }, subtitles: "none",
  } });
});
it("checks synthetic examples before publishing a preview, including independent members of a bounded package", () => {
  const load = (value: unknown) => parseSourcePackage(JSON.stringify(value));
  expect(load(source)).toEqual([source]);
  expect(load([source, { ...source, id: "other" }])).toHaveLength(2);
  for (const value of [[], [source, source], [source, { ...source, id: "other", schemaVersion: 4 }],
    { ...source, samples: [{ ...source.samples[1], expect: "found" }] },
    { ...source, samples: [{ ...source.samples[0], expect: "empty" }] },
    { ...source, response: { ...source.response, fields: { title: "missing", url: "share" } } },
  ]) expect(() => load(value)).toThrow();
  expect(() => parseSourcePackage(" ".repeat(65_537) + JSON.stringify(source))).toThrow();
});

it("checks every share and magnet channel and applies the declared filter on a mixed root array", async () => {
  const channels = ["115", "quark", "uc", "123", "guangya", "tianyi", "magnet"] as const;
  const items = channels.map(kind => ({ kind, name: "$title", ...(kind === "magnet" ? { hash: "$hash" } : { link: "$share:" + kind }) }));
  const model = { ...source, channels, auth: "none",
    response: { results: "$", fields: { title: "name", url: "link", channel: "kind", infoHash: "hash" } },
    samples: items.map(item => ({ expect: "found", response: [item] })),
  };
  const [definition] = parseSourcePackage(JSON.stringify(model));
  expect(definition!.channels).toEqual(channels);
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json([
    { kind: "magnet", name: "Tape", hash: "a".repeat(40) },
    { kind: "quark", name: "Copy", link: hit.share },
  ]));
  const provider = new ExternalConnectorProvider({
    definition: definition!, baseUrl: "http://127.0.0.1:8181", fetchImpl, channels: ["quark"],
  });
  const snapshot = await provider.search({ keyword: "Tape" });
  expect(new URL(String(fetchImpl.mock.calls[0]![0])).searchParams.get("drives")).toBe("quark");
  expect(snapshot.candidates).toMatchObject([{ type: "quark", title: "Copy" }]);
  expect(snapshot.searches).toMatchObject([{ status: "partial", count: 1, received: 2 }]);
});

it("never emits undeclared context, and skips a query with missing mandatory arguments", async () => {
  const collection = { ...source, types: ["anime"], requires: ["season", "episode"] };
  const def = JsonSourceDefinitionSchema.parse(collection);
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ code: 0, data: { total: 0, list: [] } }));
  const provider = service(def, fetchImpl);
  expect((await provider.search({ keyword: "A" })).searches).toMatchObject([{ status: "skipped" }]);
  expect((await provider.search({ keyword: "A", mediaContext: { mediaType: "movie", tmdbId: 7 } })).searches)
    .toMatchObject([{ status: "skipped", reason: "unsupported_type" }]);
  expect(fetchImpl).not.toHaveBeenCalled();
  const result = await provider.search({ keyword: "A", mediaContext: { tmdbId: 42, mediaType: "anime", season: 2, year: 2022, imdbId: "tt1234567" }, episode: 3 });
  expect(result.searches).toMatchObject([{ status: "empty" }]);
  expect(Object.fromEntries(new URL(String(fetchImpl.mock.calls[0]![0])).searchParams)).toEqual({ q: "A", s: "2", ep: "3", drives: "quark" });
});
