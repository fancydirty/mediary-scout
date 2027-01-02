import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { ExaResourceProvider } from "../src/exa-resource-provider.js";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import { RealResourceProviderV2 } from "../src/acquisition-v2/real-provider-adapter.js";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { buildSandboxToolSet } from "../src/acquisition-v2/agent-loop.js";
import { CONNECTOR_CHANNELS, type ConnectorChannel } from "../src/connector-protocol.js";
import { discoveryChannelsForStorageBrand } from "../src/storage-brands.js";

const film = "公开动画";
const mediaContext = { tmdbId: 87, mediaType: "movie" as const, year: 2008 };
const input = { keyword: film, mediaContext, workflowRunId: "fresh" };
const hash = "ab".repeat(20);
const urls = {
  "115": "https://115.com/s/BB1234?password=xy99",
  "123": "https://www.123pan.com/s/share-BB",
  quark: "https://pan.quark.cn/s/Qq11?pwd=tt99",
  uc: "https://drive.uc.cn/s/AA123",
  guangya: "https://www.guangyapan.com/s/Bb123",
  tianyi: "https://cloud.189.cn/t/Bb123",
  magnet: "magnet:?xt=urn:btih:" + hash + "&tr=https://tracker.invalid/a",
};
function rpc(text: string, sse = false) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
  return new Response(sse ? ": heartbeat\r\n\r\nevent: message\r\ndata: " + body + "\r\n\r\n" : body,
    { headers: { "content-type": sse ? "text/event-stream" : "application/json" } });
}
const header = "Title: 公开动画 (2008)\nURL: https://film.example/open\nPublished: N/A\nAuthor: N/A\nHighlights:\n";
const all = CONNECTOR_CHANNELS.map(c => film + " 2008 " + urls[c]).join("\n");
function make(fetch: typeof globalThis.fetch, channels: readonly ConnectorChannel[] = CONNECTOR_CHANNELS) {
  return new ExaResourceProvider({ fetch, channels, titles: [film, "Open Movie"] });
}

describe("keyless web discovery", () => {
  it("uses the real channel policy for all seven drives and only canonical links in the returned evidence", async () => {
    const brands = ["pan115", "pan123", "quark", "uc", "guangya", "tianyi", "pikpak"] as const;
    await fc.assert(fc.asyncProperty(fc.subarray([...brands], { minLength: 1 }), fc.boolean(), async (drives, sse) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => rpc(header + all + "\n" + all, sse));
      const channels = discoveryChannelsForStorageBrand(drives);
      const result = await make(fetch, channels).search(input);
      expect(result.provider).toBe("exa");
      expect(result.candidates.map(c => c.type).sort()).toEqual([...channels].sort());
      expect(result.candidates.every(c => c.snapshotId === result.id && c.origins?.[0]?.sourceId === "exa")).toBe(true);
      expect(JSON.stringify(result.candidates.map(c => c.title))).not.toMatch(/xy99|tt99|https?:|magnet:|abababab/i);
      expect(JSON.stringify(result)).not.toContain("tracker.invalid");
      const [url, req] = fetch.mock.calls[0]!;
      expect(url).toBe("https://mcp.exa.ai/mcp");
      expect(req).toMatchObject({ method: "POST", redirect: "error" });
      const payload = JSON.parse(String(req?.body));
      expect(payload.params.name).toBe("web_search_exa");
      expect(payload.params.arguments.query).toContain(film);
      expect(JSON.stringify(req)).not.toMatch(/fresh|workflowRunId|llmApiKey|apiKey|Authorization|cookie|tmdbId/i);
    }), { numRuns: 20, examples: brands.map(b => [[b], true]) });
  });

  it("never promotes a page, a title, a bare hash, an invalid locator or the model's own links", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => rpc(header + [hash, "https://a.example/s/abc",
      "https://evilpan.quark.cn/s/bad", "https://pan.quark.cn/s/abc/unsupported", "magnet:?xt=urn:btih:" + hash + "ff",
      "https://film.example/?url=https://pan.quark.cn/s/wrong", "https://user@pan.quark.cn/s/abc"].join("\n")));
    const provider = make(fetch);
    expect((await provider.search(input)).candidates).toEqual([]);
    await expect(provider.search({ ...input, keyword: "private chat https://pan.quark.cn/s/model" })).rejects.toThrow();
    await expect(provider.search({ ...input, web: { pageIds: [999] } })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves the release's own heading and display name without borrowing labels from a different row", async () => {
    const provider = make(async () => rpc(header.replace("公开动画 (2008)", "N/A") +
      "### Open Movie (2008)\n\nCommentary track\n" + urls.quark + "\nOriginal audio " +
      urls.magnet + "&dn=Open+Movie+%282008%29+1080p\n"));
    const snapshot = await provider.search(input);
    expect(snapshot.candidates[0]?.title).toContain("Open Movie (2008)");
    expect(snapshot.candidates[0]?.title).not.toContain("Original audio");
    expect(snapshot.candidates[1]?.title).toContain("Open Movie (2008) 1080p");
    expect(snapshot.candidates[1]?.title).not.toContain("Commentary track");
  });

  it("binds page numbers to this lookup, redacts raw links, and uses the existing sandbox registry and rejection filters", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(rpc(header + "公开放映", true))
      .mockResolvedValueOnce(rpc("# 公开动画 (2008)\nURL: https://film.example/open\n\n" + all));
    const web = make(fetch, ["quark", "magnet"]);
    const registry = new CandidateRegistry();
    const provider = new RealResourceProviderV2({ provider: web, workflowRunId: "run", mediaContext, registry,
      rejectedResources: { list: async () => [{ linkKey: "magnet:" + hash, label: "bad", sizeBytes: null }] } });
    const sandbox = new TaskSandbox({ provider, titleTerms: [film] });
    const tools = buildSandboxToolSet(sandbox, { movie: true });
    await sandbox.primeRawSnapshot(film);
    expect(sandbox.viewResourceSnapshot()).toMatchObject({ candidateCount: 0, webPages: [expect.objectContaining({ id: 1 })] });
    const output = await tools.searchWebResources!.execute!({ pageIds: [1] }, { toolCallId: "r", messages: [] });
    expect(output).toMatchObject({ snapshot: { id: "s2", candidates: [{ id: "s2-1", drive: "quark" }] } });
    expect(JSON.stringify(output)).not.toMatch(/tt99|https?:|magnet:|abababab/);
    expect(registry.get("s2-1")).toMatchObject({ type: "quark", providerPayload: { password: "tt99", url: "https://pan.quark.cn/s/Qq11" } });
    expect(provider.snapshots().flatMap(s => s.candidates)).toHaveLength(1);
    expect(JSON.parse(String(fetch.mock.calls[1]![1]!.body)).params).toMatchObject({
      name: "web_fetch_exa", arguments: { urls: ["https://film.example/open"] },
    });
    expect(buildSandboxToolSet(sandbox, { stagingRecovery: true })).not.toHaveProperty("searchWebResources");
  });

  it("distinguishes a failed protocol and a rate limit from zero results, and caps simultaneous calls", async () => {
    for (const [response, status] of [
      [new Response("provider secret", { status: 429 }), "unreachable"],
      [new Response("not JSON"), "protocol_error"],
      [rpc("Tool is unavailable, contact support."), "protocol_error"],
      [Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ text: "provider secret" }] } }), "unreachable"],
    ] as const) {
      const result = await make(async () => response).search(input);
      expect(result.sourceHealth?.status).toBe(status);
      expect(result.candidates).toEqual([]);
      expect(JSON.stringify(result)).not.toContain("provider secret");
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => rpc(header + all));
    const provider = make(fetch);
    await Promise.allSettled(CONNECTOR_CHANNELS.map(channel => provider.search({ ...input, web: { channel } })));
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

it("shares a concurrent request, honors the MCP error channel, and never contacts the provider again once rate-limited", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ jsonrpc: "2.0", id: 1,
    error: { code: 429, message: "provider secret" } }));
  const web = make(fetch);
  const results = await Promise.all([web.search(input), web.search(input)]);
  for (const result of results) {
    expect(result.sourceHealth).toMatchObject({ status: "unreachable", errorCode: "EXA_RATE_LIMIT" });
    expect(JSON.stringify(result)).not.toContain("provider secret");
  }
  await expect(web.search({ ...input, keyword: "Open Movie" })).rejects.toThrow(/limit/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("attaches only the access code explicitly paired with the observed share, never an adjacent release's", async () => {
  const provider = make(async () => rpc(header +
    "Open Movie 2008 https://pan.quark.cn/s/Bb11 提取码：abcd\n" +
    "Other movie https://pan.quark.cn/s/Bb22\nOther version https://pan.quark.cn/s/Bb33?pwd=abc9 访问码: bad1"));
  const snapshot = await provider.search(input);
  expect(snapshot.candidates.map(c => c.providerPayload.password)).toEqual(["abcd", undefined]);
  expect(JSON.stringify(snapshot.candidates.map(c => c.title))).not.toMatch(/abcd|abc9|bad1/);
});

it("keeps a genuine server-side retry usable after an initial error without masking timeouts as empty", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(rpc("No results found."));
  const provider = new RealResourceProviderV2({ provider: make(fetch), registry: new CandidateRegistry(),
    workflowRunId: "run", mediaContext });
  const sandbox = new TaskSandbox({ provider, titleTerms: [film], presearchRetryDelayMs: 0 });
  await sandbox.primeRawSnapshot(film);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await sandbox.reportNoCoverage("本次未命中")).toMatchObject({ searchesPerformed: 1 });
  expect(sandbox.auditTrail().some(e => e.type === "web_search_incomplete")).toBe(false);
});

it("keeps request pages isolated, rejects private hosts, and detects oversized and malformed MCP responses", async () => {
  const rpcBody = { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: header + all }] } };
  for (const response of [
    Response.json(rpcBody), rpc("Title: Local\nURL: http://127.0.0.1:9100/test\nHighlights:\n" + all),
    rpc("Title: Not public\nURL: https://user:password@host.local/path\nHighlights:\n" + all),
    new Response("{}", { headers: { "content-length": String(3 * 1024 * 1024) } }),
  ]) {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response);
    const web = make(fetch);
    expect(await web.search(input)).toMatchObject({ candidates: [], sourceHealth: { status: "protocol_error" } });
    expect(web.web.pages()).toEqual([]);
    await expect(web.search({ ...input, web: { pageIds: [1] } })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});
