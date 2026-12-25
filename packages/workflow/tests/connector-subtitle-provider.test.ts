import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AssrtSubtitleProvider,
  CompositeSubtitleProvider,
  CONNECTOR_SUBTITLE_TICKET_TTL_SECONDS,
  CONNECTOR_SYNTHETIC_MAX_ID,
  CONNECTOR_SYNTHETIC_MIN_ID,
  ConnectorSubtitleFileSchema,
  ConnectorSubtitleHitSchema,
  ConnectorSubtitleProvider,
  createLocalSubtitleLandingPort,
  createSqliteWorkflowRepository,
  createSubtitleProviderFromConfig,
  downloadExternalSubtitleBytes,
  FakeResourceProviderV2,
  readLocalSubtitleFile,
  signConnectorSubtitleTicket,
  SUBDL_SYNTHETIC_MAX_ID,
  SUBDL_SYNTHETIC_MIN_ID,
  SubdlSubtitleProvider,
  TaskSandbox,
  verifyConnectorSubtitleTicket,
  XUNLEI_SYNTHETIC_MAX_ID,
  XUNLEI_SYNTHETIC_MIN_ID,
  type ConnectorSubtitleProviderOptions,
} from "../src/index.js";

const now = 1_700_000_000_000;
const text = "1\n00:00:01,000 --> 00:00:03,000\n你好，Mediary 🎬\n";
const filename = "Movie.chs.srt";
const hit = { ref: "episode_ref-12", title: "Movie", lang: "zh", releaseSite: "Index", voteScore: 7 };
const scope = { accountId: "account", connectorId: "connector-a", configRev: 2 };
const ticketSecret = "test-hmac-key";
const baseUrl = "http://127.0.0.1:7878/connector";
const mediaContext = { tmdbId: 77, imdbId: "tt0123456", mediaType: "movie", year: 2001 } as const;

function transport(file: unknown = { filename, text }) {
  return vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith("/search")) {
      return Response.json({ status: "degraded", reason: "upstream", results: [hit, { ...hit, ref: "../bad" }, hit] });
    }
    return Response.json(file);
  });
}

function config(fetchImpl: typeof fetch, overrides: Partial<ConnectorSubtitleProviderOptions> = {}): ConnectorSubtitleProviderOptions {
  return { baseUrl, fetchImpl, now: () => now, ...scope, ticketSecret, ...overrides };
}

describe("connector subtitle search and detail", () => {
  it("reports fault, partial, unsupported, empty and incompatible subtitle text separately without failing acquisition", async () => {
    const replies = [
      { status: "fault", reason: "timeout", results: [] }, { status: "ok", results: [] },
      { status: "degraded", reason: "upstream", results: [hit] }, { filename, text: "<html>unsupported</html>" },
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(replies.shift()));
    const onObservation = vi.fn();
    const provider = new ConnectorSubtitleProvider(config(fetchImpl, { onObservation }));
    expect(await provider.search("Test")).toEqual([]);
    expect(await provider.search("Test")).toEqual([]);
    const [partial] = await provider.search("Test");
    expect(await provider.detail(partial!.id)).toEqual([]);
    const limited = new ConnectorSubtitleProvider(config(fetchImpl, { query: { requires: ["imdbId"] }, onObservation }));
    expect(await limited.search("Test")).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(onObservation.mock.calls).toMatchObject([
      ["search", { status: "failed", reason: "timeout" }],
      ["search", { status: "empty" }],
      ["search", { status: "partial", count: 1 }],
      ["fetch", { status: "failed", reason: "incompatible_text" }],
      ["search", { status: "skipped", missing: ["imdbId"] }],
    ]);
    expect(JSON.stringify(onObservation.mock.calls)).not.toContain(hit.ref);
  });

  it("does not report a clean empty result when the only subtitle service cannot search this media type", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: "ok", results: [] }));
    const forTv = new ConnectorSubtitleProvider(config(fetchImpl, { mediaContext, query: { types: ["tv"] } }));
    const incomplete = vi.fn();
    expect(await new CompositeSubtitleProvider({ connectors: [forTv] }).search("Test", incomplete)).toEqual([]);
    expect(incomplete).toHaveBeenCalledOnce();
    expect(fetchImpl).not.toHaveBeenCalled();
    incomplete.mockClear();
    const all = new ConnectorSubtitleProvider(config(fetchImpl, { mediaContext }));
    expect(await new CompositeSubtitleProvider({ connectors: [forTv, all] }).search("Test", incomplete)).toEqual([]);
    expect(incomplete).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("posts search context and fetches inline text with opaque ref only", async () => {
    const fetchImpl = transport({ filename, text, url: "https://unused.invalid/" });
    const provider = new ConnectorSubtitleProvider(config(fetchImpl, { mediaContext, episode: 2 }));
    const candidates = await provider.search("Movie");
    expect(candidates).toHaveLength(1);
    const candidate = candidates[0]!;
    expect(candidate).toMatchObject({ title: hit.title, lang: "zh", releaseSite: "Index", voteScore: 7, source: "connector", externalId: expect.any(String) });
    expect(candidate.id).toBeGreaterThanOrEqual(CONNECTOR_SYNTHETIC_MIN_ID);
    expect(candidate.id).toBeLessThanOrEqual(CONNECTOR_SYNTHETIC_MAX_ID);
    expect(await provider.detail(candidate.id)).toEqual([{ filename, url: "", inlineText: text }]);
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])).toEqual([
      [`${baseUrl}/subtitles/search`, "POST", { keyword: "Movie", mediaContext, episode: 2 }],
      [`${baseUrl}/subtitles/fetch`, "POST", { ref: hit.ref }],
    ]);
  });

  it("routes multiple connectors from the cache and fresh composites via scoped tickets", async () => {
    const leftFetch = transport();
    const rightFetch = transport({ filename: "Right.srt", text });
    const options = [config(leftFetch), config(rightFetch, { connectorId: "connector-b" })];
    const active = createSubtitleProviderFromConfig({ connectors: options })!;
    const [left, right] = await active.search("Movie");
    expect(left!.id).not.toBe(right!.id);
    expect(await active.detail(right!.id)).toEqual([{ filename: "Right.srt", url: "", inlineText: text }]);
    leftFetch.mockClear(); rightFetch.mockClear();
    const fresh = createSubtitleProviderFromConfig({ connectors: [...options].reverse() })!;
    expect(await fresh.detail(left!.id)).toEqual([]);
    expect(fresh.resolveCandidateSource(left!.id)).toBe("connector");
    expect(await fresh.detailByCandidate({ id: left!.id, externalId: left!.externalId })).toEqual([{ filename, url: "", inlineText: text }]);
    expect(await fresh.detailByCandidate({ id: right!.id, externalId: left!.externalId })).toEqual([]);
    expect(await fresh.detailByCandidate({ id: left!.id, externalId: right!.externalId })).toEqual([]);
    expect(leftFetch).toHaveBeenCalledOnce();
    expect(rightFetch).not.toHaveBeenCalled();
    for (const changed of [{ configRev: "next" }, { accountId: "another" }, { now: () => now + CONNECTOR_SUBTITLE_TICKET_TTL_SECONDS * 1000 }]) {
      const newProvider = createSubtitleProviderFromConfig({ connectors: [config(leftFetch, changed)] })!;
      expect(await newProvider.detailByCandidate(left!)).toEqual([]);
    }
    expect(leftFetch).toHaveBeenCalledOnce();
  });

  it("sanitizes and bounds subtitle labels without breaking Unicode", async () => {
    for (const field of ["title", "lang", "releaseSite"]) {
      for (const forbidden of ["\u0000", "\ud800", "\udfff"]) {
        expect(ConnectorSubtitleHitSchema.safeParse({ ...hit, [field]: `bad${forbidden}` }).success).toBe(false);
      }
    }
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: "ok", results: [{
      ...hit, title: `A\n\tB${"x".repeat(235)}🎬 extra`, lang: `zh\u001f${"x".repeat(80)}`, releaseSite: `A\x7f${"B".repeat(80)}`,
    }] }));
    const [candidate] = await new ConnectorSubtitleProvider(config(fetchImpl)).search("Movie");
    expect(candidate?.title).toBe(`A B${"x".repeat(235)}🎬`);
    expect(candidate?.lang).toHaveLength(64);
    expect(candidate?.releaseSite).toHaveLength(80);
    expect(candidate?.releaseSite).toMatch(/^A B/);
  });

  it("keeps an expired ticket usable in the searching instance, never a fresh one", async () => {
    let clock = now;
    const opts = config(transport(), { now: () => clock });
    const current = createSubtitleProviderFromConfig({ connectors: [opts] })!;
    const [candidate] = await current.search("Movie");
    clock += CONNECTOR_SUBTITLE_TICKET_TTL_SECONDS * 1000;
    expect(await current.detailByCandidate(candidate!)).toHaveLength(1);
    expect(await current.detailByCandidate({ ...candidate!, externalId: "tampered" })).toEqual([]);
    expect(await createSubtitleProviderFromConfig({ connectors: [opts] })!.detailByCandidate(candidate!)).toEqual([]);
  });

  it("supports unsigned same-run search/detail without enabling unsigned stateless lookup", async () => {
    const fetchImpl = transport();
    const opts: ConnectorSubtitleProviderOptions = { baseUrl, fetchImpl, connectorId: "dev", configRev: 1 };
    const current = createSubtitleProviderFromConfig({ connectors: [opts] })!;
    const [candidate] = await current.search("Movie");
    expect(candidate?.externalId).toBeUndefined();
    expect(await current.detail(candidate!.id)).toHaveLength(1);
    const fresh = createSubtitleProviderFromConfig({ connectors: [opts] })!;
    expect(await fresh.detailByCandidate({ id: candidate!.id, externalId: hit.ref })).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("isolates historical namespaces from connector IDs and bounds SubDL", async () => {
    const assrt = new AssrtSubtitleProvider({ token: "test", fetchJson: vi.fn() });
    const subdl = new SubdlSubtitleProvider({ apiKey: "test", fetchJson: vi.fn() });
    const assrtDetail = vi.spyOn(assrt, "detail").mockResolvedValue([]);
    const subdlDetail = vi.spyOn(subdl, "detail").mockResolvedValue([]);
    const fetchImpl = transport();
    const composite = new CompositeSubtitleProvider({ assrt, subdl, connectors: [new ConnectorSubtitleProvider(config(fetchImpl))] });
    for (const id of [SUBDL_SYNTHETIC_MIN_ID, SUBDL_SYNTHETIC_MAX_ID]) {
      expect(composite.resolveCandidateSource(id)).toBe("subdl");
      await composite.detail(id);
      expect(subdlDetail).toHaveBeenCalledWith(id);
    }
    for (const id of [XUNLEI_SYNTHETIC_MIN_ID, XUNLEI_SYNTHETIC_MAX_ID]) {
      expect(composite.resolveCandidateSource(id)).toBe("xunlei");
      expect(await composite.detail(id)).toEqual([]);
      expect(await composite.detailByCandidate({ id, source: "assrt", externalId: "https://legacy.example/old.srt" })).toEqual([]);
    }
    for (const id of [CONNECTOR_SYNTHETIC_MIN_ID, CONNECTOR_SYNTHETIC_MAX_ID]) {
      expect(composite.resolveCandidateSource(id)).toBe("connector");
      expect(await composite.detailByCandidate({ id, source: "subdl", externalId: "bad" })).toEqual([]);
    }
    expect(composite.resolveCandidateSource(CONNECTOR_SYNTHETIC_MAX_ID + 1)).toBeUndefined();
    expect(subdlDetail).toHaveBeenCalledTimes(2);
    expect(assrtDetail).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("authenticates ticket contents and enforces expiration at 30 minutes", () => {
    const signed = signConnectorSubtitleTicket({ ...scope, ref: hit.ref }, ticketSecret, now);
    expect(verifyConnectorSubtitleTicket(signed, ticketSecret, scope, now)).toEqual({
      ...scope, ref: hit.ref, v: 1, exp: now / 1000 + CONNECTOR_SUBTITLE_TICKET_TTL_SECONDS,
    });
    const tampered = `${signed[0] === "a" ? "b" : "a"}${signed.slice(1)}`;
    expect(verifyConnectorSubtitleTicket(tampered, ticketSecret, scope, now)).toBeNull();
    expect(verifyConnectorSubtitleTicket(signed, "wrong-secret", scope, now)).toBeNull();
    expect(verifyConnectorSubtitleTicket(signed, ticketSecret, scope, now + CONNECTOR_SUBTITLE_TICKET_TTL_SECONDS * 1000)).toBeNull();
  });

  it.each([
    { filename: "../Movie.srt", text }, { filename: "Movie.txt", text }, { filename: "sub\\Movie.srt", text },
    { filename, text: `<html>${text}</html>` }, { filename, text: `{\"error\":\"bad\"}\n${text}` },
    { filename, text: "notice --> but no timestamps" }, { filename, text: `${text}\0` }, { filename, text: `${text}\ud800` },
    { filename, text: `${text}${"你".repeat(1_500_000)}` }, { filename: "Film.ass", text: "[Script Info]\nDialogue: bad" },
    { filename: "Wrong.vtt", text }, { filename: "Wrong.vtt", text: `WEBVTT\n\n${text}` },
    { filename: "Malformed.ass", text: "[Events]\nDialogue: 0,0:01:01.00,0:01:03.00,Hi\n" },
  ])("rejects unsafe filenames or non-subtitle text (#%#)", async (file) => {
    const provider = new ConnectorSubtitleProvider(config(transport(file)));
    const [candidate] = await provider.search("Movie");
    expect(await provider.detail(candidate!.id)).toEqual([]);
  });

  it.each([
    { filename, text }, { filename: "Movie.ass", text: "[Script Info]\n[Events]\nDialogue: 0,0:01:01.00,0:01:03.00,Default,,0,0,0,,Hi\n" },
    { filename: "Movie.vtt", text: "WEBVTT\n\n00:01.000 --> 00:02.000\nhi\n" },
    { filename: "Movie.ssa", text: "[Events]\nDialogue: Marked=0,0:01:01.00,0:01:03.00,Default,,0,0,0,,Hi\n" },
  ])("accepts subtitle cues in supported formats: $filename", (file) => {
    expect(ConnectorSubtitleFileSchema.safeParse(file).success).toBe(true);
  });

  it("rejects default network downloads for the historical subtitle source before parsing the URL", async () => {
    await expect(downloadExternalSubtitleBytes("not a URL", { source: "xunlei", maxBytes: 1024 }))
      .rejects.toThrow("LOCAL_SUBTITLE_DOWNLOAD_DISABLED: legacy subtitle source network download is retired");
  });

  it("lands inline UTF-8 through the real sandbox and SQLite store without downloading URLs or persisting tickets", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "connector-subtitles-"));
    const repository = createSqliteWorkflowRepository({ path: join(rootDir, "workflow.db") });
    const fetchBinary = vi.fn(async () => Buffer.from("1\n00:00:01,000 --> 00:00:03,000\n历史迅雷字幕\n"));
    try {
      const fetchImpl = transport();
      const provider = createSubtitleProviderFromConfig({ connectors: [config(fetchImpl)] })!;
      const localSubtitlePort = createLocalSubtitleLandingPort({ repository, accountId: scope.accountId, tmdbId: 77, mediaType: "movie", rootDir, fetchBinary });
      const sandbox = new TaskSandbox({ provider: new FakeResourceProviderV2({}), localSubtitlePort });
      await sandbox.primeSubtitleSnapshot("Movie", provider);
      const candidateId = Number(/\[(3\d{9})\]/.exec(sandbox.viewSubtitleSnapshot().document)?.[1]);
      expect(await sandbox.transferSubtitle({ candidateId })).toMatchObject({ status: "succeeded", landedCount: 1, episodes: ["MOVIE"] });
      expect(fetchBinary).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await localSubtitlePort.landAssrtFiles({ candidateId: XUNLEI_SYNTHETIC_MIN_ID, source: "xunlei", files: [{ filename: "Legacy.srt", url: "https://legacy.example/subtitle.srt" }] });
      const rows = await repository.listLocalSubtitles({ accountId: scope.accountId, tmdbId: 77, mediaType: "movie" });
      expect(rows.map((row) => row.source).sort()).toEqual(["connector", "xunlei"]);
      const subtitle = rows.find((row) => row.source === "connector")!;
      expect(subtitle.sourceRef).toBe(`connector:${candidateId}`);
      expect((await readLocalSubtitleFile({ rootDir, storageKey: subtitle.storageKey }))?.toString("utf8")).toBe(text);
    } finally {
      repository.close();
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("reports timeout for both stalled connector requests and HTTP 504", async () => {
    const onObservation = vi.fn();
    const incomplete: Array<string | undefined> = [];

    // 1. HTTP 504
    const provider504 = new ConnectorSubtitleProvider(config(
      vi.fn<typeof fetch>(async () => new Response("gateway timeout", { status: 504 })),
      { onObservation },
    ));
    expect(await provider504.search("Test", (issue) => incomplete.push(issue))).toEqual([]);
    expect(incomplete).toEqual(["timeout"]);
    expect(onObservation).toHaveBeenLastCalledWith("search", expect.objectContaining({ status: "failed", reason: "timeout" }));

    // 2. Stalled request hitting the endpoint deadline
    const timeoutController = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutController.signal);
    try {
      const stalled = vi.fn<typeof fetch>(async (_url, init) => {
        queueMicrotask(() => timeoutController.abort(new DOMException("The operation timed out.", "TimeoutError")));
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        });
      });
      const providerStalled = new ConnectorSubtitleProvider(config(stalled, { onObservation }));
      expect(await providerStalled.search("Test", (issue) => incomplete.push(issue))).toEqual([]);
      expect(incomplete).toEqual(["timeout", "timeout"]);
      expect(onObservation).toHaveBeenLastCalledWith("search", expect.objectContaining({ status: "failed", reason: "timeout" }));
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});
