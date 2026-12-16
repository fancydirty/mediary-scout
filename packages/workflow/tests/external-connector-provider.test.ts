import { describe, expect, it, vi } from "vitest";
import {
  brandDiscoveryChannels,
  canonicalizeInfoHash,
  canonicalizeShareCandidateUrl,
  CompositeResourceProvider,
  deadLinkKey,
  ConnectorManifestSchema,
  ConnectorMediaReplySchema,
  ConnectorSearchRequestSchema,
  ConnectorSubtitleReplySchema,
  discoveryChannelsForStorageBrand,
  ExternalConnectorProvider,
  isLlmAuthError,
  isLlmHttpStatusError,
  isLlmModelGoneError,
  isLlmRateLimitError,
  isLlmServerError,
  JevPrefilterProvider,
  RealResourceProviderV2,
  TmdbMetadataProvider,
  CandidateRegistry,
  resourceLinkKey,
  validateRuntimeConfig,
  type ResourceSearchInput,
  type ShareBrand,
} from "../src/index.js";

const baseUrl = "http://127.0.0.1:9876/prefix";
const context = { tmdbId: 1009, mediaType: "anime", season: 2, year: 2026, imdbId: "tt0123456" } as const;
const hash = "000102030405060708090a0b0c0d0e0f10111213";
const base32 = "AAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQT";
const fixture = [
  ["115", "http://anxia.com/s/Share1?password=abcd&tracking=1#preview", "https://anxia.com/s/Share1"],
  ["quark", "https://pan.quark.cn/s/Share2?passcode=abcd&tracking=1", "https://pan.quark.cn/s/Share2"],
  ["uc", "https://drive.uc.cn/s/Share3?pwd=abcd&tracking=1", "https://drive.uc.cn/s/Share3"],
  ["guangya", "https://www.guangyapan.com/s/Share_4/?code=abcd&tracking=1", "https://www.guangyapan.com/s/Share_4"],
  ["123", "https://www.123912.com/s/Share-5?password=abcd&tracking=1", "https://www.123912.com/s/Share-5"],
  ["tianyi", "https://cloud.189.cn/web/share?tracking=1&code=Share6&accessCode=abcd", "https://cloud.189.cn/t/Share6"],
] as const satisfies ReadonlyArray<readonly [ShareBrand, string, string]>;

const hit = { kind: "share", brand: "115", title: "Episode", url: "https://115.com/s/Scope" } as const;

function provider(data: unknown, options: Partial<ConstructorParameters<typeof ExternalConnectorProvider>[0]> = {}) {
  return new ExternalConnectorProvider({ baseUrl, connectorLabel: "My Index", fetchImpl: async () => Response.json(data), ...options });
}

describe("Connector protocol v1 schemas", () => {
  const manifest = { protocol: "mediary-connector", protocolVersion: 1, name: "Connector", version: "1.0.0-beta.1+build", capabilities: { media: [], subtitles: "none" } };
  it("validates manifest fields and request identity", () => {
    expect(ConnectorManifestSchema.safeParse(manifest).success).toBe(true);
    for (const patch of [{ name: "name\u202e" }, { name: "a".repeat(65) }, { name: "\0" }, { version: "1.01.0" }, { version: "1.0.0-01" }, { capabilities: { media: ["other"], subtitles: "none" } }]) {
      expect(ConnectorManifestSchema.safeParse({ ...manifest, ...patch }).success).toBe(false);
    }
    expect(ConnectorSearchRequestSchema.safeParse({ keyword: "x", mediaContext: context, channels: ["115"] }).success).toBe(true);
    expect(ConnectorSearchRequestSchema.safeParse({ keyword: "x", mediaContext: { ...context, imdbId: "unverified" } }).success).toBe(false);
    expect(ConnectorSearchRequestSchema.safeParse({ keyword: "x".repeat(257) }).success).toBe(false);
  });

  it("caps valid results after salvage, without charging malformed neighbours against the cap", () => {
    const media = Array.from({ length: 501 }, (_, i) => ({ ...hit, title: `电影 🎬 ${i}` }));
    const subtitles = Array.from({ length: 31 }, (_, i) => ({ ref: `valid_ref-${i}`, title: "Title", lang: "zh" }));
    expect(ConnectorMediaReplySchema.parse({ status: "ok", results: [{ ...hit, brand: "magnet" }, ...media] }).results)
      .toEqual(media.slice(0, 500));
    expect(ConnectorSubtitleReplySchema.parse({ status: "degraded", reason: "timeout", results: [null, ...subtitles] }).results)
      .toEqual(subtitles.slice(0, 30));
  });

  it("rejects invalid envelopes while dropping individual hits with invalid UTF-16 or refs", () => {
    expect(ConnectorMediaReplySchema.safeParse({ status: "fault", reason: "auth", results: [null] }).success).toBe(false);
    expect(ConnectorMediaReplySchema.safeParse({ status: "degraded", reason: "secret prose", results: [] }).success).toBe(false);
    for (const field of ["title", "url", "password", "postedAt"]) {
      for (const bad of ["\0", "\ud800", "\udfff"]) {
        expect(ConnectorMediaReplySchema.parse({ status: "ok", results: [{ ...hit, [field]: bad }, hit] }).results).toEqual([hit]);
      }
    }
    const subtitle = { ref: "valid_ref-2", title: "Title", lang: "zh" };
    expect(ConnectorSubtitleReplySchema.parse({ status: "ok", results: [subtitle, { ...subtitle, ref: "../ref" }] }).results).toEqual([subtitle]);
  });
});

describe("share and magnet canonicalization", () => {
  it.each(fixture)("recognizes %s, preserves access codes and removes tracking", (brand, original, url) => {
    expect(canonicalizeShareCandidateUrl(original, brand, "abcd")).toEqual({ url, password: "abcd" });
    expect(resourceLinkKey(url)).not.toBeNull();
    expect(canonicalizeShareCandidateUrl(original, brand, "bad")).toBeNull();
    expect(canonicalizeShareCandidateUrl(original, "quark" === brand ? "115" : "quark")).toBeNull();
  });

  it.each(["115.com", "115cdn.com", "anxia.com"])("allows 115 share host %s", (host) => {
    expect(canonicalizeShareCandidateUrl(`https://${host}/s/share`, "115")).toEqual({ url: `https://${host}/s/share` });
  });

  it.each(["123pan.com", "123684.com", "123865.com", "123912.com", "123pan.cn", "123684.cn", "123865.cn", "123912.cn", "123592.cn"])("allows 123 share host %s and its www alias", (host) => {
    for (const prefix of ["", "www."]) expect(canonicalizeShareCandidateUrl(`https://${prefix}${host}/s/share`, "123")).not.toBeNull();
  });

  it("rejects malformed or misleading share identities and conflicting embedded passwords", () => {
    expect(canonicalizeShareCandidateUrl("https://123pan.com.invalid/s/share", "123")).toBeNull();
    expect(canonicalizeShareCandidateUrl("https://bad.invalid/?return=https://123pan.com/s/share", "123")).toBeNull();
    expect(canonicalizeShareCandidateUrl("https://xcloud.189.cn/t/share", "tianyi")).toBeNull();
    expect(canonicalizeShareCandidateUrl("https://cloud.189.cn/web/share?fake-code=share", "tianyi")).toBeNull();
    expect(canonicalizeShareCandidateUrl("https://115.com/s/share?password=a&password=b", "115")).toBeNull();
    expect(canonicalizeShareCandidateUrl("https://pan.quark.cn/s/share-more", "quark")).toBeNull();
    expect(canonicalizeShareCandidateUrl("https://user@pan.quark.cn/s/share", "quark")).toBeNull();
  });

  it("extracts Quark/UC fragment passcodes without retaining the fragment", () => {
    for (const [brand, url] of [["quark", "https://pan.quark.cn/s/Abc"], ["uc", "https://drive.uc.cn/s/Abc"]] as const) {
      expect(canonicalizeShareCandidateUrl(`${url}#pwd=1234`, brand)).toEqual({ url, password: "1234" });
      expect(canonicalizeShareCandidateUrl(`${url}#1234`, brand)).toEqual({ url, password: "1234" });
      expect(canonicalizeShareCandidateUrl(`${url}?pwd=1234#xyz`, brand)).toBeNull();
    }
  });

  it("does not key BTIH inside HTTP URLs or conflicting legacy magnets", () => {
    for (const url of [`https://other.example/btih:${hash}`, `magnet:?xt=urn:btih:${hash}&xt=urn:btih:${"c".repeat(40)}`]) {
      expect(deadLinkKey(url)).toBeNull();
      expect(resourceLinkKey(url)).toBeNull();
    }
  });

  it("decodes base32 and hex to a single BTIH and strips private tracker params", () => {
    const magnetUri = `magnet:?xt=urn:btih:${hash}`;
    for (const raw of [base32, base32.toLowerCase(), hash.toUpperCase(), `magnet:?xt=${encodeURIComponent(`urn:btih:${base32}`)}&xt=urn:btih:${hash}&tr=SECRET`]) {
      expect(canonicalizeInfoHash(raw)).toEqual({ infoHash: hash, magnetUri });
    }
    expect(canonicalizeInfoHash(`magnet:?xt=urn:btih:${hash}&xt=urn:btih:${"a".repeat(40)}`)).toBeNull();
    expect(canonicalizeInfoHash(`magnet:?xt=urn:btih:${hash}extraneous`)).toBeNull();
    expect(canonicalizeInfoHash("A".repeat(31))).toBeNull();
  });
});

describe("ExternalConnectorProvider", () => {
  it("sends verified context and channels; persists only validated, canonical candidates", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: "ok", results: [
      ...fixture.map(([brand, url]) => ({ kind: "share", brand, title: brand, url })),
      { kind: "magnet", title: "Torrent", infoHash: base32, seeders: 7 },
      { ...hit, url: "https://invalid.example/s/Bad" },
    ] }));
    const channels = ["115", "quark", "uc", "guangya", "123", "tianyi", "magnet"] as const;
    const snapshot = await provider(null, { fetchImpl, channels }).search({ keyword: "动漫", mediaContext: context, workflowRunId: "r1" });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${baseUrl}/search`);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({ keyword: "动漫", mediaContext: context, channels });
    expect(snapshot.sourceHealth).toEqual({ status: "degraded", reason: "invalid_hits", unhealthySources: ["My Index"] });
    expect(snapshot.id).toMatch(/^connector_r1_/);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([...fixture.map(([, , url]) => url), `magnet:?xt=urn:btih:${hash}`]);
    expect(snapshot.candidates.slice(0, 6).every((c) => c.providerPayload.password === "abcd")).toBe(true);
  });

  it("deduplicates a single reply while retaining access codes and metadata", async () => {
    const snapshot = await provider({ status: "ok", results: [
      { ...hit, postedAt: "2026-06-01" }, { ...hit, url: "https://anxia.com/s/Scope?password=1234", sizeBytes: 9 },
      { kind: "magnet", title: "Torrent", infoHash: base32, sizeBytes: 12 },
      { kind: "magnet", title: "Torrent", infoHash: hash, seeders: 0 },
    ] }).search({ keyword: "x" });
    expect(snapshot.candidates.map((c) => c.providerPayload)).toEqual([
      { url: "https://anxia.com/s/Scope", password: "1234", postedAt: "2026-06-01", sizeBytes: 9 },
      { url: `magnet:?xt=urn:btih:${hash}`, infoHash: hash, seeders: 0, sizeBytes: 12 },
    ]);
  });

  it("uses a valid hit next to a malformed one instead of failing the whole search", async () => {
    const snapshot = await provider({ status: "ok", results: [null, hit, { kind: "bad" }] }).search({ keyword: "x" });
    expect(snapshot.candidates).toMatchObject([{ title: hit.title }]);
    expect(snapshot.sourceHealth).toEqual({ status: "degraded", reason: "invalid_hits", unhealthySources: ["My Index"] });
  });

  it("does not mistake an entirely malformed result array for a healthy zero", async () => {
    const snapshot = await provider({ status: "ok", results: [{ kind: "bad" }] }).search({ keyword: "x" });
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth).toMatchObject({ status: "protocol_error", errorCode: "CONNECTOR_BAD_HITS" });
  });

  it("allows a search to wait longer than the old 20s deadline in a connector queue", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl: typeof fetch = () => new Promise((resolve) => {
        setTimeout(() => resolve(Response.json({ status: "ok", results: [hit] })), 45_000);
      });
      const pending = provider(null, { fetchImpl }).search({ keyword: "x" });
      await vi.advanceTimersByTimeAsync(45_000);
      expect((await pending).candidates).toMatchObject([{ title: hit.title }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flags a reply that had in-channel hits but none could be canonicalized", async () => {
    const snapshot = await provider({ status: "ok", results: [{ ...hit, url: "https://incorrect.example/s/Scope" }] }, { channels: ["115"] }).search({ keyword: "x" });
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth).toMatchObject({ status: "protocol_error", errorCode: "CONNECTOR_BAD_HITS" });
  });

  it("does not promote hits outside requested channels", async () => {
    const snapshot = await provider({ status: "ok", results: [hit] }, { channels: ["quark"] }).search({ keyword: "x" });
    expect(snapshot.candidates).toEqual([]);
  });

  it("preserves partial evidence and explicit upstream failures", async () => {
    const partial = await provider({ status: "degraded", results: [hit], reason: "rate_limited" }).search({ keyword: "x" });
    expect(partial.candidates).toHaveLength(1);
    expect(partial.sourceHealth).toEqual({ status: "degraded", unhealthySources: ["My Index"], reason: "rate_limited" });
    const fault = await provider({ status: "fault", results: [], reason: "timeout" }).search({ keyword: "x" });
    expect(fault.candidates).toEqual([]);
    expect(fault.sourceHealth).toMatchObject({ status: "unreachable", unhealthySources: ["My Index"], errorCode: "CONNECTOR_TIMEOUT" });
  });

  it.each([
    [async () => new Response("bad json"), "protocol_error", "CONNECTOR_INVALID_JSON"],
    [async () => Response.json({ status: "ok", results: { kind: "bad" } }), "protocol_error", "CONNECTOR_INVALID_JSON"],
    [async () => new Response(null, { status: 401 }), "unreachable", "CONNECTOR_AUTH"],
    [async () => new Response(null, { status: 500 }), "unreachable", "CONNECTOR_HTTP_ERROR"],
    [async () => { throw new Error("socket disconnected"); }, "unreachable", "CONNECTOR_UNREACHABLE"],
  ] as const)("does not turn transport or schema failures into empty evidence (#%#)", async (fetchImpl, status, errorCode) => {
    const snapshot = await provider(null, { fetchImpl }).search({ keyword: "x" });
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth).toMatchObject({ status, errorCode, unhealthySources: ["My Index"] });
  });

  it("dedupes by share identity, preferring the password, and flags zero sources", async () => {
    const first = provider({ status: "ok", results: [hit, { ...hit, url: "https://115.com/s/Other" }] });
    const second = provider({ status: "ok", results: [{ ...hit, url: "https://anxia.com/s/Scope?password=1234" }] });
    const composite = new CompositeResourceProvider({ providers: [{ name: "A", provider: first }, { name: "B", provider: second }] });
    const snapshot = await composite.search({ keyword: "x" });
    expect(snapshot.candidates.map((entry) => entry.providerPayload)).toEqual([
      { url: "https://anxia.com/s/Scope", password: "1234" }, { url: "https://115.com/s/Other" },
    ]);
    expect((await new CompositeResourceProvider({ providers: [] }).search({ keyword: "x" })).sourceHealth).toMatchObject({ status: "unhealthy", errorCode: "NO_SEARCH_SOURCE" });
  });

  it("resolves TMDB external IDs once per run, preserving context across adapter, Jev, and composite", async () => {
    const fetchJson = vi.fn(async (url: string) => {
      expect(new URL(url).pathname).toBe(`/3/tv/${context.tmdbId}/external_ids`);
      return { imdb_id: context.imdbId };
    });
    const metadataProvider = new TmdbMetadataProvider({ readToken: "fixture", fetchJson });
    const getExternalIds = vi.spyOn(metadataProvider, "getExternalIds");
    const search = vi.fn(async ({ keyword }: ResourceSearchInput) => ({ id: keyword, provider: "test", keyword, candidates: [], createdAt: "now" }));
    const composite = new CompositeResourceProvider({ providers: [{ name: "Index", provider: { search } }] });
    const jev = new JevPrefilterProvider({ inner: composite, target: { title: "Title", kind: "tv", aliases: [] }, judge: { judgeCandidates: vi.fn() }, log: () => undefined });
    const { imdbId: _id, ...mediaContext } = context;
    const adapter = new RealResourceProviderV2({ provider: jev, registry: new CandidateRegistry(), workflowRunId: "r2", mediaContext, metadataProvider });
    await Promise.all([adapter.search("one"), adapter.search("two"), adapter.getMediaContext()]);
    expect(getExternalIds).toHaveBeenCalledExactlyOnceWith("tv", context.tmdbId);
    expect(fetchJson).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledWith({ keyword: "one", workflowRunId: "r2", mediaContext: context });
    expect(search).toHaveBeenCalledWith({ keyword: "two", workflowRunId: "r2", mediaContext: context });
  });
});

it("selects channels from drive capabilities without any default fallback", () => {
  expect(brandDiscoveryChannels("pan115")).toEqual(["115", "magnet"]);
  expect(brandDiscoveryChannels("guangya")).toEqual(["guangya", "magnet"]);
  expect(brandDiscoveryChannels("pan123")).toEqual(["123", "magnet"]);
  expect(brandDiscoveryChannels("constructor")).toEqual([]);
  expect(discoveryChannelsForStorageBrand([])).toEqual([]);
  expect(discoveryChannelsForStorageBrand(["quark", "pan123", "uc", "guangya", "tianyi", "invalid"])).toEqual(["quark", "123", "magnet", "uc", "guangya", "tianyi"]);
});

it.each(["RESOURCE_SOURCE_FAULT:", "CONNECTOR_AUTH_FAILED", "PROWLARR_AUTH_FAILED"])("does not classify discovery fault %s as an LLM fault even when wrapped", (marker) => {
  const cause = new Error(`${marker} invalid api key; model not found; too many requests; internal server error`);
  for (const statusCode of [401, 429, 500]) {
    const failure = Object.assign(new Error("Request failed", { cause }), { statusCode });
    for (const classify of [isLlmAuthError, isLlmRateLimitError, isLlmServerError, isLlmModelGoneError, isLlmHttpStatusError]) {
      expect(classify(failure)).toBe(false);
      expect(classify({ statusCode, errorCode: marker })).toBe(false);
    }
  }
});

it.each(["connector", "pansou"])("treats %s as a live workflow adapter", (value) => {
  expect(() => validateRuntimeConfig({ MEDIA_TRACK_WORKFLOW_ADAPTER: value, MEDIA_TRACK_AGENT_ADAPTER: "vercel-ai" })).not.toThrow();
  expect(() => validateRuntimeConfig({ MEDIA_TRACK_WORKFLOW_ADAPTER: value, MEDIA_TRACK_AGENT_ADAPTER: "fake" })).toThrow("MEDIA_TRACK_AGENT_ADAPTER_REQUIRED_FOR_LIVE_WORKFLOW");
});
