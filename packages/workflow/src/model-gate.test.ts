import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReasoningProviderOptions, createAgentModel, createAgentProviderConfig } from "./agent-model.js";
import {
  BUILTIN_FALLBACK_CATALOG,
  FREE_LLM_PRESET,
  MODEL_GATE_MIN_RELEASE_DATE,
  canonicalCustomHeadersEntries,
  evaluateModelCapability,
  isModelGateBlocked,
  lookupModelInCatalog,
  normalizeCustomHeaders,
  normalizeLlmBaseUrl,
} from "./model-gate-shared.js";
import {
  clearModelCatalogCache,
  fetchDistilledModelCatalog,
  fetchDistilledModelCatalogFull,
  probeModelToolCapability,
  fetchWithPinnedAddress,
  hasOutboundHttpProxyEnv,
  createGuardedEndpointFetch,
} from "./model-gate.js";

describe("model-gate-shared & catalog normalization", () => {
  it("only treats proxy variables supported by the configured dispatcher as active", () => {
    expect(hasOutboundHttpProxyEnv({ ALL_PROXY: "http://proxy.test:8080" } as NodeJS.ProcessEnv)).toBe(false);
    expect(hasOutboundHttpProxyEnv({ HTTP_PROXY: "http://proxy.test:8080" } as NodeJS.ProcessEnv)).toBe(true);
  });

  it("decompresses buffered gzip, deflate, and br responses and removes stale encoding headers", async () => {
    const http = await import("node:http");
    const zlib = await import("node:zlib");
    const encodings = [
      { name: "gzip", compress: (b: Buffer) => zlib.gzipSync(b) },
      { name: "deflate", compress: (b: Buffer) => zlib.deflateSync(b) },
      { name: "br", compress: (b: Buffer) => zlib.brotliCompressSync(b) },
    ] as const;
    for (const enc of encodings) {
      const server = http.createServer((req, res) => {
        expect(req.headers["accept-encoding"]).toBe("identity");
        const body = enc.compress(Buffer.from(JSON.stringify({ ok: true, enc: enc.name })));
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": enc.name,
          "content-length": String(body.length),
        });
        res.end(body);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("server did not bind");
        const response = await fetchWithPinnedAddress(
          `http://127.0.0.1:${address.port}/`,
          { address: "127.0.0.1", family: 4 },
          { method: "GET", headers: { "Accept-Encoding": "gzip, br" } },
        );
        expect(await response.json()).toEqual({ ok: true, enc: enc.name });
        expect(response.headers.has("content-encoding")).toBe(false);
        expect(response.headers.has("content-length")).toBe(false);
      } finally {
        server.close();
      }
    }
  });

  it("decompresses streaming gzip, deflate, and br responses cleanly", async () => {
    const http = await import("node:http");
    const zlib = await import("node:zlib");
    const encodings = [
      { name: "gzip", compress: (b: Buffer) => zlib.gzipSync(b) },
      { name: "deflate", compress: (b: Buffer) => zlib.deflateSync(b) },
      { name: "br", compress: (b: Buffer) => zlib.brotliCompressSync(b) },
    ] as const;
    for (const enc of encodings) {
      const payload = `data: {"chunk":"${enc.name}"}\n\n`;
      const server = http.createServer((_req, res) => {
        const body = enc.compress(Buffer.from(payload));
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "content-encoding": enc.name,
          "content-length": String(body.length),
        });
        res.end(body);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("server did not bind");
        const response = await fetchWithPinnedAddress(
          `http://127.0.0.1:${address.port}/stream`,
          { address: "127.0.0.1", family: 4 },
          { method: "GET", stream: true },
        );
        expect(response.headers.has("content-encoding")).toBe(false);
        expect(response.headers.has("content-length")).toBe(false);
        expect(await response.text()).toBe(payload);
      } finally {
        server.close();
      }
    }
  });

  it("handles oversize, abort, and corrupt compressed streams without uncaught exceptions", async () => {
    const http = await import("node:http");
    const zlib = await import("node:zlib");
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);

    // 1. Oversize compressed streaming response
    const oversizeServer = http.createServer((_req, res) => {
      const big = zlib.gzipSync(Buffer.from("A".repeat(4096)));
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(big);
    });
    // 2. Corrupt gzip streaming response
    const corruptServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(Buffer.from("not-valid-gzip-bytes"));
    });
    // 3. Slow compressed streaming response aborted mid-stream
    const abortServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      const gz = zlib.createGzip();
      gz.pipe(res);
      gz.write("data: first\n\n");
      gz.flush();
      res.on("close", () => gz.destroy());
    });

    await Promise.all([
      new Promise<void>((r) => oversizeServer.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => corruptServer.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => abortServer.listen(0, "127.0.0.1", r)),
    ]);

    try {
      const addr1 = oversizeServer.address();
      if (!addr1 || typeof addr1 === "string") throw new Error("server1 did not bind");
      const oversizeRes = await fetchWithPinnedAddress(
        `http://127.0.0.1:${addr1.port}/`,
        { address: "127.0.0.1", family: 4 },
        { method: "GET", stream: true, maxResponseBytes: 64 },
      );
      await expect(oversizeRes.text()).rejects.toThrow(/exceeded size limit/i);

      const addr2 = corruptServer.address();
      if (!addr2 || typeof addr2 === "string") throw new Error("server2 did not bind");
      const corruptRes = await fetchWithPinnedAddress(
        `http://127.0.0.1:${addr2.port}/`,
        { address: "127.0.0.1", family: 4 },
        { method: "GET", stream: true },
      );
      await expect(corruptRes.text()).rejects.toThrow();

      const addr3 = abortServer.address();
      if (!addr3 || typeof addr3 === "string") throw new Error("server3 did not bind");
      const controller = new AbortController();
      const abortRes = await fetchWithPinnedAddress(
        `http://127.0.0.1:${addr3.port}/`,
        { address: "127.0.0.1", family: 4 },
        { method: "GET", stream: true, signal: controller.signal },
      );
      const reader = abortRes.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      controller.abort(new Error("client-cancelled"));
      await expect(reader.read()).rejects.toThrow(/client-cancelled|abort/i);

      // Allow any async stream error events to settle
      await new Promise((r) => setTimeout(r, 20));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      oversizeServer.close();
      corruptServer.close();
      abortServer.close();
    }
  });

  it("createGuardedEndpointFetch aborts promptly while materializing a stalled stream request body", async () => {
    const prevHttp = process.env.HTTP_PROXY;
    const prevHttps = process.env.HTTPS_PROXY;
    const prevHttpLower = process.env.http_proxy;
    const prevHttpsLower = process.env.https_proxy;
    try {
      delete process.env.HTTP_PROXY;
      delete process.env.HTTPS_PROXY;
      delete process.env.http_proxy;
      delete process.env.https_proxy;
      const guarded = createGuardedEndpointFetch({
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      const controller = new AbortController();
      const body = new ReadableStream<Uint8Array>({ pull() { return new Promise<void>(() => undefined); } });
      const started = Date.now();
      const pending = guarded("https://api.example.com/v1/chat", {
        method: "POST",
        body,
        signal: controller.signal,
        duplex: "half",
      } as RequestInit);
      setTimeout(() => controller.abort(new Error("stream-body-aborted")), 20);
      await expect(pending).rejects.toThrow("stream-body-aborted");
      expect(Date.now() - started).toBeLessThan(100);
    } finally {
      if (prevHttp !== undefined) process.env.HTTP_PROXY = prevHttp;
      if (prevHttps !== undefined) process.env.HTTPS_PROXY = prevHttps;
      if (prevHttpLower !== undefined) process.env.http_proxy = prevHttpLower;
      if (prevHttpsLower !== undefined) process.env.https_proxy = prevHttpsLower;
    }
  });

  it("createGuardedEndpointFetch preserves Request method, headers, body, and signal on both pinned and delegated paths", async () => {
    const http = await import("node:http");
    let seenMethod = "";
    let seenAuth = "";
    let seenBody = "";
    const server = http.createServer(async (req, res) => {
      seenMethod = req.method ?? "";
      seenAuth = String(req.headers["authorization"] ?? "");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      seenBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const prevHttp = process.env.HTTP_PROXY;
    const prevHttps = process.env.HTTPS_PROXY;
    const prevHttpLower = process.env.http_proxy;
    const prevHttpsLower = process.env.https_proxy;
    try {
      delete process.env.HTTP_PROXY;
      delete process.env.HTTPS_PROXY;
      delete process.env.http_proxy;
      delete process.env.https_proxy;
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("server did not bind");

      // Pinned path with Request object
      const pinnedGuarded = createGuardedEndpointFetch({
        lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
      });
      const req1 = new Request(`http://127.0.0.1:${address.port}/v1/chat`, {
        method: "POST",
        headers: { authorization: "Bearer req-token", "content-type": "application/json" },
        body: JSON.stringify({ hello: "pinned" }),
      });
      const res1 = await pinnedGuarded(req1);
      expect(res1.status).toBe(200);
      expect(seenMethod).toBe("POST");
      expect(seenAuth).toBe("Bearer req-token");
      expect(seenBody).toBe('{"hello":"pinned"}');

      // Aborted Request signal on pinned path rejects immediately
      const abortCtrl = new AbortController();
      abortCtrl.abort(new Error("pre-aborted"));
      const abortedReq = new Request(`http://127.0.0.1:${address.port}/v1/chat`, {
        method: "POST",
        body: "{}",
        signal: abortCtrl.signal,
      });
      await expect(pinnedGuarded(abortedReq)).rejects.toThrow(/pre-aborted|abort/i);

      // Delegated path preserves Request instance
      let capturedInput: RequestInfo | URL | undefined;
      const delegatedGuarded = createGuardedEndpointFetch({
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async (input, init) => {
          capturedInput = input;
          expect(init?.redirect).toBe("error");
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      const req2 = new Request("https://api.example.com/v1/chat", {
        method: "POST",
        headers: { "x-custom": "keep" },
        body: JSON.stringify({ hello: "delegated" }),
      });
      const res2 = await delegatedGuarded(req2);
      expect(res2.status).toBe(200);
      expect(capturedInput).toBeInstanceOf(Request);
      expect((capturedInput as Request).method).toBe("POST");
      expect((capturedInput as Request).headers.get("x-custom")).toBe("keep");
      expect(await (capturedInput as Request).text()).toBe('{"hello":"delegated"}');
    } finally {
      if (prevHttp !== undefined) process.env.HTTP_PROXY = prevHttp;
      if (prevHttps !== undefined) process.env.HTTPS_PROXY = prevHttps;
      if (prevHttpLower !== undefined) process.env.http_proxy = prevHttpLower;
      if (prevHttpsLower !== undefined) process.env.https_proxy = prevHttpsLower;
      server.close();
    }
  });
  it("ships both >=20 passing 2026-06+ models and legacy/deprecated offline-gate models without polluting fallback providerModels", async () => {
    const entries = Object.values(BUILTIN_FALLBACK_CATALOG);
    const passing = entries.filter(
      (item) =>
        evaluateModelCapability({
          baseURL: "https://api.example.com/v1",
          modelId: item.id,
          catalog: BUILTIN_FALLBACK_CATALOG,
        }).status === "pass",
    );
    expect(passing.length).toBeGreaterThanOrEqual(20);
    for (const item of passing) {
      expect(item.releaseDate).toBeTruthy();
      expect(item.releaseDate! >= MODEL_GATE_MIN_RELEASE_DATE).toBe(true);
      expect(item.toolCall).toBe(true);
      expect(item.context).toBeGreaterThanOrEqual(128_000);
    }

    // Legacy & deprecated models must be detected even offline (never degraded to "unknown")
    const gpt35 = evaluateModelCapability({ modelId: "gpt-3.5-turbo", catalog: BUILTIN_FALLBACK_CATALOG });
    expect(gpt35.status).toBe("warn_small_context");
    expect(gpt35.decision).toBe("block");
    expect(isModelGateBlocked(gpt35)).toBe(true);

    const r1 = evaluateModelCapability({ modelId: "deepseek-r1", catalog: BUILTIN_FALLBACK_CATALOG });
    expect(r1.status).toBe("warn_no_tools");
    expect(r1.decision).toBe("block");

    expect(evaluateModelCapability({ modelId: "gpt-4o", catalog: BUILTIN_FALLBACK_CATALOG })).toMatchObject({
      status: "warn_outdated",
      decision: "warn",
    });
    expect(evaluateModelCapability({ modelId: "gpt-4o-mini", catalog: BUILTIN_FALLBACK_CATALOG })).toMatchObject({
      status: "warn_outdated",
      decision: "warn",
    });
    expect(
      evaluateModelCapability({ modelId: "claude-3-5-sonnet-20241022", catalog: BUILTIN_FALLBACK_CATALOG }),
    ).toMatchObject({
      status: "warn_deprecated",
      decision: "warn",
    });
    expect(evaluateModelCapability({ modelId: "deepseek-v2.5", catalog: BUILTIN_FALLBACK_CATALOG })).toMatchObject({
      status: "warn_deprecated",
      decision: "warn",
    });
    expect(
      evaluateModelCapability({ modelId: "qwen2.5-72b-instruct", catalog: BUILTIN_FALLBACK_CATALOG }),
    ).toMatchObject({
      status: "warn_outdated",
      decision: "warn",
    });

    // Offline fallback providerModels picker must ONLY expose modern passing models
    clearModelCatalogCache();
    const offline = await fetchDistilledModelCatalogFull({
      url: "https://offline.example/models",
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    expect(offline.source).toBe("fallback");
    for (const list of Object.values(offline.providerModels)) {
      for (const item of list) {
        expect(
          evaluateModelCapability({
            baseURL: "https://api.example.com/v1",
            modelId: item.id,
            catalog: offline.models,
          }).status,
        ).toBe("pass");
      }
    }
    clearModelCatalogCache();
  });

  it("normalizes provider prefixes, routing tags, date suffixes, dot/hyphen variants, and mixed case", () => {
    expect(lookupModelInCatalog("anthropic/claude-sonnet-5-5", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "claude-sonnet-5-5",
    );
    expect(lookupModelInCatalog("claude-sonnet-5.5:exacto", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "claude-sonnet-5-5",
    );
    expect(lookupModelInCatalog("claude-sonnet-5-5-20260928", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "claude-sonnet-5-5",
    );
    expect(lookupModelInCatalog("openai/gpt-6-2-sol:nitro", BUILTIN_FALLBACK_CATALOG)?.id).toBe("gpt-6.2-sol");
    expect(lookupModelInCatalog("deepseek/deepseek-flash:online", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "deepseek-flash",
    );
    expect(lookupModelInCatalog("MiniMax-M3.1-Flash", BUILTIN_FALLBACK_CATALOG)?.id).toBe("MiniMax-M3.1-Flash");
    expect(lookupModelInCatalog("deepseek-ai/DeepSeek-V4.1-Flash", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "deepseek-v4.1-flash",
    );
    expect(lookupModelInCatalog("deepseek-v4.1-flash-1017", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "deepseek-v4.1-flash",
    );
    expect(lookupModelInCatalog("gpt-6.1-sol", BUILTIN_FALLBACK_CATALOG)?.id).toBe("gpt-6.1-sol");
  });

  it("returns accurate verdicts for free preset, deprecated, no-tools, small-context, outdated, and unknown models", () => {
    const customCatalog = {
      ...BUILTIN_FALLBACK_CATALOG,
      "old-deprecated": {
        id: "old-deprecated",
        name: "Old Deprecated",
        provider: "test",
        releaseDate: "2026-09-01",
        toolCall: true,
        structuredOutput: true,
        context: 256_000,
        output: 32_000,
        status: "deprecated",
      },
      "no-tools-model": {
        id: "no-tools-model",
        name: "No Tools",
        provider: "test",
        releaseDate: "2026-09-01",
        toolCall: false,
        structuredOutput: false,
        context: 256_000,
        output: 32_000,
      },
      "tiny-ctx": {
        id: "tiny-ctx",
        name: "Tiny Ctx",
        provider: "test",
        releaseDate: "2026-09-01",
        toolCall: true,
        structuredOutput: true,
        context: 32_000,
        output: 4_096,
      },
      "legacy-2025": {
        id: "legacy-2025",
        name: "Legacy 2025",
        provider: "test",
        releaseDate: "2025-11-01",
        toolCall: true,
        structuredOutput: true,
        context: 256_000,
        output: 32_000,
      },
      "missing-context": {
        id: "missing-context",
        name: "Missing Context",
        provider: "test",
        releaseDate: "2026-10-01",
        toolCall: true,
        structuredOutput: true,
        context: 0,
        output: 32_000,
      },
      "missing-release-date": {
        id: "missing-release-date",
        name: "Missing Release Date",
        provider: "test",
        releaseDate: null,
        toolCall: true,
        structuredOutput: true,
        context: 256_000,
        output: 32_000,
      },
    };

    expect(evaluateModelCapability({
      baseURL: `${FREE_LLM_PRESET.baseURL}/`,
      modelId: FREE_LLM_PRESET.modelId,
      catalog: customCatalog,
    })).toMatchObject({ status: "free_fallback", decision: "allow", source: "preset" });
    expect(evaluateModelCapability({
      baseURL: "https://relay.example/v1",
      modelId: FREE_LLM_PRESET.modelId,
      catalog: customCatalog,
    }).source).toBe("catalog");

    for (const [id, status] of [["no-tools-model", "warn_no_tools"], ["tiny-ctx", "warn_small_context"]] as const) {
      const modelId = `vendor/${id}:free`;
      expect(evaluateModelCapability({
        baseURL: FREE_LLM_PRESET.baseURL,
        modelId,
        catalog: { ...customCatalog, [modelId]: { ...customCatalog[id], id: modelId } },
      })).toMatchObject({ status, decision: "block", source: "catalog" });
    }
    expect(evaluateModelCapability({ baseURL: FREE_LLM_PRESET.baseURL, modelId: "amazon/ergo-1.0", catalog: customCatalog }).source)
      .toBe("catalog");

    expect(evaluateModelCapability({ modelId: "old-deprecated", catalog: customCatalog })).toMatchObject({
      status: "warn_deprecated",
      decision: "warn",
    });
    expect(evaluateModelCapability({ modelId: "no-tools-model", catalog: customCatalog })).toMatchObject({
      status: "warn_no_tools",
      decision: "block",
    });
    expect(evaluateModelCapability({ modelId: "tiny-ctx", catalog: customCatalog })).toMatchObject({
      status: "warn_small_context",
      decision: "block",
    });
    expect(evaluateModelCapability({ modelId: "legacy-2025", catalog: customCatalog })).toMatchObject({
      status: "warn_outdated",
      decision: "warn",
    });
    expect(evaluateModelCapability({ modelId: "totally-unknown-xyz", catalog: customCatalog })).toMatchObject({
      status: "unknown",
      decision: "allow",
    });
    // Missing critical metadata (context <= 0 or releaseDate === null) must NEVER silently pass!
    expect(evaluateModelCapability({ modelId: "missing-context", catalog: customCatalog })).toMatchObject({
      status: "unknown",
      decision: "warn",
    });
    expect(evaluateModelCapability({ modelId: "missing-release-date", catalog: customCatalog })).toMatchObject({
      status: "unknown",
      decision: "warn",
    });
  });

  it("strips /chat/completions and /messages suffixes generically with no vendor-specific rewrite", () => {
    expect(normalizeLlmBaseUrl("https://api.anthropic.com/v1/messages/")).toBe("https://api.anthropic.com/v1");
    expect(normalizeLlmBaseUrl("https://api.deepseek.com/v1/chat/completions")).toBe("https://api.deepseek.com/v1");
    expect(normalizeLlmBaseUrl("https://api.kimi.com/coding")).toBe("https://api.kimi.com/coding");
    expect(normalizeLlmBaseUrl("https://api.kimi.com/coding/")).toBe("https://api.kimi.com/coding");
    expect(normalizeLlmBaseUrl("https://api.kimi.com/coding/v1/messages")).toBe("https://api.kimi.com/coding/v1");
  });

  it("validates customHeaders by blocking routing/security headers while allowing User-Agent and x-* headers", () => {
    expect(normalizeCustomHeaders({ "User-Agent": "MyClient/1.0", "x-app": "demo", "x-tenant": "home" })).toEqual({
      ok: true,
      headers: { "User-Agent": "MyClient/1.0", "x-app": "demo", "x-tenant": "home" },
    });
    for (const forbidden of [
      "Host",
      "Content-Length",
      "Transfer-Encoding",
      "Connection",
      "Forwarded",
      "Proxy-Authorization",
      "X-Forwarded-For",
      "X-Forwarded-Host",
      "TE",
      "Upgrade",
      "Authorization",
      "Content-Type",
      "Accept-Encoding",
      "__proto__",
      "constructor",
      "prototype",
      "toString",
    ]) {
      expect(normalizeCustomHeaders({ [forbidden]: "bad" }).ok, forbidden).toBe(false);
    }
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    expect(normalizeCustomHeaders(protoPayload).ok).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(normalizeCustomHeaders({ "x-crlf": "ok\r\nevil" }).ok).toBe(false);
    expect(normalizeCustomHeaders({ "x-non-latin": "中文" }).ok).toBe(false);
    expect(normalizeCustomHeaders({ "x-emoji": "🎬" }).ok).toBe(false);
    expect(normalizeCustomHeaders({ "x-high": "a\u0100b" }).ok).toBe(false);
    expect(normalizeCustomHeaders({ "X-Dup": "a", "x-dup": "b" }).ok).toBe(false);
    expect(
      normalizeCustomHeaders(Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`x-h-${i}`, "v"]))).ok,
    ).toBe(false);
    expect(normalizeCustomHeaders({ "x-long": "a".repeat(1025) }).ok).toBe(false);
    expect(canonicalCustomHeadersEntries({ "x-B": "2", "x-a": "1", "User-Agent": "ua" })).toEqual([
      ["User-Agent", "ua"],
      ["x-a", "1"],
      ["x-B", "2"],
    ]);
  });
});

describe("probeModelToolCapability", () => {
  afterEach(() => {
    clearModelCatalogCache();
    vi.restoreAllMocks();
  });

  it("sends tool_choice='auto', max_tokens=8192, and dual Authorization + api-key headers for OpenAI-compatible endpoints", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if ((capturedBody.messages as unknown[]).length === 4) {
        return Response.json({ choices: [{ message: { content: "The probe succeeded." }, finish_reason: "stop" }] });
      }
      const userMsg = (capturedBody.messages as Array<{ content: string }>)[1]!.content;
      const nonceMatch = /nonce="([^"]+)"/.exec(userMsg);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: "call_ping",
                    type: "function",
                    function: {
                      name: "ping_mediary_probe",
                      arguments: JSON.stringify({ nonce: nonceMatch?.[1], ok: true }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const res = await probeModelToolCapability({
      baseURL: "https://api.deepseek.com/v1",
      modelId: "deepseek-flash",
      apiKey: "sk-test-12345678",
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    expect(capturedUrl).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(capturedHeaders.Authorization).toBe("Bearer sk-test-12345678");
    expect(capturedHeaders["api-key"]).toBe("sk-test-12345678");
    expect(capturedHeaders["User-Agent"]).toBeUndefined();
    expect(capturedBody.tool_choice).toBe("auto");
    expect(capturedBody.max_tokens).toBe(8192);
  });

  it("retries automatically with max_completion_tokens when a reasoning endpoint rejects max_tokens with HTTP 400", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(parsed);
      if ("max_tokens" in parsed) {
        return new Response(
          JSON.stringify({
            error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      if ((parsed.messages as unknown[]).length === 4) {
        return Response.json({ choices: [{ message: { content: "The probe succeeded." }, finish_reason: "stop" }] });
      }
      const userMsg = (parsed.messages as Array<{ content: string }>)[1]!.content;
      const nonce = /nonce="([^"]+)"/.exec(userMsg)?.[1];
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: "call_ping",
                    type: "function",
                    function: {
                      name: "ping_mediary_probe",
                      arguments: JSON.stringify({ nonce, ok: true }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const res = await probeModelToolCapability({
      baseURL: "https://api.openai.com/v1",
      modelId: "gpt-6.2-sol",
      apiKey: "sk-openai-test",
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toHaveProperty("max_tokens", 8192);
    for (const body of bodies.slice(1)) {
      expect(body).toHaveProperty("max_completion_tokens", 8192);
      expect(body).not.toHaveProperty("max_tokens");
    }
  });

  it.each([
    { status: 429, code: "1302" },
    { status: 200, code: "429" },
  ])("recovers from two transient $status/$code responses and completes both phases", async ({ status, code }) => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (fetchImpl.mock.calls.length <= 2) {
        return Response.json({ error: { code, message: "您的账户已达到速率限制，请您控制请求频率" } }, {
          status, headers: { "Retry-After": "0" },
        });
      }
      if (body.messages.length === 4) {
        return Response.json({ choices: [{ message: { content: "Probe succeeded." }, finish_reason: "stop" }] });
      }
      const nonce = /nonce="([^"]+)"/.exec(body.messages[1].content)?.[1];
      return Response.json({ choices: [{ message: { tool_calls: [{
        id: "ping", function: { name: "ping_mediary_probe", arguments: JSON.stringify({ nonce, ok: true }) },
      }] } }] });
    });

    const result = await probeModelToolCapability({
      baseURL: "https://open.bigmodel.cn/api/paas/v4", modelId: "glm-test", timeoutMs: 1_000, fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchImpl.mock.calls[1]![1]?.body).toBe(fetchImpl.mock.calls[0]![1]?.body);
    expect(fetchImpl.mock.calls[2]![1]?.body).toBe(fetchImpl.mock.calls[0]![1]?.body);
    expect(new Set(fetchImpl.mock.calls.map((call) => call[1]?.signal)).size).toBe(1);
  });

  it.each([
    [JSON.stringify({ error: { code: 1302, message: "您的账户已达到速率限制，请您控制请求频率" } }), "触发服务商限流（HTTP 429）：[1302] 您的账户已达到速率限制，请您控制请求频率", 3],
    [JSON.stringify({ error: { code: "1113", message: "账户余额不足" } }), "服务商余额或配额不足（HTTP 429）：[1113] 账户余额不足", 1],
    [JSON.stringify({ error: { code: 1308 } }), "服务商余额或配额不足（HTTP 429）：[1308]", 1],
    [JSON.stringify({ error: { code: "1309", message: "套餐已到期" } }), "服务商余额或配额不足（HTTP 429）：[1309] 套餐已到期", 1],
    [JSON.stringify({ error: { type: "insufficient_quota", message: "Current plan exhausted" } }), "服务商余额或配额不足（HTTP 429）：[insufficient_quota] Current plan exhausted", 1],
    ["You exceeded your current quota, please check your plan and billing details.", "服务商余额或配额不足（HTTP 429）：You exceeded your current quota, please check your plan and billing details.", 1],
    ["Your credit balance is too low to access the API.", "服务商余额或配额不足（HTTP 429）：Your credit balance is too low to access the API.", 1],
    ["预扣费额度失败: 令牌额度已用尽", "服务商余额或配额不足（HTTP 429）：预扣费额度失败: 令牌额度已用尽", 1],
    ["请升级套餐：已达到使用上限", "服务商余额或配额不足（HTTP 429）：请升级套餐：已达到使用上限", 1],
    ["已达到每分钟使用上限", "触发服务商限流（HTTP 429）：已达到每分钟使用上限", 3],
    ["已达到每分钟令牌额度限制", "触发服务商限流（HTTP 429）：已达到每分钟令牌额度限制", 3],
    ["Quota exceeded; resets in 30 seconds", "触发服务商限流（HTTP 429）：Quota exceeded; resets in 30 seconds", 3],
    ["  Too many   requests for sk-test-probe  ", "触发服务商限流（HTTP 429）：Too many requests for [已隐藏]", 3],
    ["", "触发服务商限流或余额/配额不足（HTTP 429），请检查配额或稍后重试。", 3],
  ] as const)("reports a 429 body %s without retrying known quota failures", async (body, summary, calls) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, { status: 429, headers: { "Retry-After": "0" } }));
    const result = await probeModelToolCapability({
      baseURL: "https://probe.example.com/v1", modelId: "test-probe", apiKey: "sk-test-probe", fetchImpl,
    });
    expect(result).toMatchObject({ ok: false, reason: "http_429", summary });
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });

  it.each(["30", new Date(Date.now() + 60 * 60_000).toUTCString()])("doesn't retry before a long Retry-After (%s)", async (retryAfter) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("Too many requests", {
      status: 429, headers: { "Retry-After": retryAfter },
    }));
    const result = await probeModelToolCapability({
      baseURL: "https://probe.example.com/v1", modelId: "test-probe", timeoutMs: 1_000, fetchImpl,
    });
    expect(result).toMatchObject({ ok: false, reason: "http_429" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("redacts a key echoed by a gateway error without an HTTP code", async () => {
    const result = await probeModelToolCapability({
      baseURL: "https://probe.example.com/v1", modelId: "test-probe", apiKey: "sk-example-test",
      fetchImpl: async () => Response.json({ error: { code: "rejected", message: "Rejected key sk-example-test" } }),
    });
    expect(result).toMatchObject({ reason: "gateway_error", summary: "接口返回错误：Rejected key [已隐藏]" });
  });

  it("preserves the upstream 429 when a short Retry-After won't fit the shared deadline", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("Too many requests", { status: 429, headers: { "Retry-After": "2" } }));
    const result = await probeModelToolCapability({
      baseURL: "https://probe.example.com/v1", modelId: "test-probe", timeoutMs: 1_000, fetchImpl,
    });
    expect(result).toMatchObject({ ok: false, reason: "http_429", summary: "触发服务商限流（HTTP 429）：Too many requests" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("diagnoses HTTP 402 Payment Required / Insufficient Balance without retrying and redacts secrets (#355)", async () => {
    const fetch402 = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({ error: { message: "Insufficient Balance for sk-secret-402", type: "invalid_request_error" } }),
        { status: 402 },
      ),
    );
    const res = await probeModelToolCapability({
      baseURL: "https://probe.example.com/v1",
      modelId: "deepseek-chat",
      apiKey: "sk-secret-402",
      fetchImpl: fetch402,
    });
    expect(fetch402).toHaveBeenCalledOnce();
    expect(res).toMatchObject({
      ok: false,
      reason: "http_402",
      summary: "模型服务商余额或配额不足（HTTP 402），请充值或更换模型渠道：[invalid_request_error] Insufficient Balance for [已隐藏]",
    });

    const empty402 = await probeModelToolCapability({
      baseURL: "https://probe.example.com/v1",
      modelId: "deepseek-chat",
      fetchImpl: async () => new Response("", { status: 402 }),
    });
    expect(empty402).toMatchObject({
      ok: false,
      reason: "http_402",
      summary: "模型服务商余额或配额不足（HTTP 402），请充值或更换模型渠道。",
    });
  });

  it("detects HTTP 200 { error } fake-success gateway envelopes", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: 503, message: "Upstream provider overloaded" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const res = await probeModelToolCapability({
      baseURL: "https://api.kilo.ai/api/gateway",
      modelId: "nvidia/nemotron-3-ultra-550b-a55b:free",
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toBe("gateway_error");
    expect(res.summary).toContain("503");
  });

  it("probes api.anthropic.com and custom gateways uniformly over Chat Completions and forwards validated customHeaders", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
      if (parsed.messages.length === 4) {
        return Response.json({ choices: [{ message: { content: "The probe succeeded." }, finish_reason: "stop" }] });
      }
      const userMsg = parsed.messages[1]!.content;
      const nonce = /nonce="([^"]+)"/.exec(userMsg)?.[1];
      return Response.json({
        choices: [{
          message: {
            tool_calls: [{
              id: "call_ping",
              type: "function",
              function: { name: "ping_mediary_probe", arguments: JSON.stringify({ nonce, ok: true }) },
            }],
          },
        }],
      });
    };

    const res = await probeModelToolCapability({
      baseURL: "https://api.anthropic.com/v1",
      modelId: "claude-sonnet-5-5",
      apiKey: "sk-ant-test-9999",
      customHeaders: { "User-Agent": "MyGatewayClient/2.0", "x-app": "custom-app", Host: "evil.example" },
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/chat/completions");
    expect(calls[0]!.headers.Authorization).toBe("Bearer sk-ant-test-9999");
    expect(calls[0]!.headers["api-key"]).toBe("sk-ant-test-9999");
    expect(calls[0]!.headers["User-Agent"]).toBe("MyGatewayClient/2.0");
    expect(calls[0]!.headers["x-app"]).toBe("custom-app");
    expect(calls[0]!.headers.Host).toBeUndefined();
    expect(calls[0]!.headers["anthropic-version"]).toBeUndefined();
  });

  it("redacts arbitrary custom header values echoed in HTTP errors, gateway envelopes, and network exceptions", async () => {
    const headerSecret = "hdr-secret-alpha-9988";
    const uaSecret = "SecretClientToken/7.2";
    const apiKey = "sk-key-beta-7766";

    const http400 = await probeModelToolCapability({
      baseURL: "https://probe.example.com/v1",
      modelId: "test-probe",
      apiKey,
      customHeaders: { "x-custom-auth": headerSecret, "User-Agent": uaSecret },
      fetchImpl: async () => new Response(`bad header ${headerSecret} from ${uaSecret} with ${apiKey}`, { status: 400 }),
    });
    expect(http400.ok).toBe(false);
    expect(http400.summary).not.toContain(headerSecret);
    expect(http400.summary).not.toContain(uaSecret);
    expect(http400.summary).not.toContain(apiKey);
    expect(http400.summary).toContain("[已隐藏]");

    const gwErr = await probeModelToolCapability({
      baseURL: "https://probe.example.com/v1",
      modelId: "test-probe",
      customHeaders: { "x-custom-auth": headerSecret },
      fetchImpl: async () => Response.json({ error: { code: "rejected", message: `echo ${headerSecret}` } }),
    });
    expect(gwErr.ok).toBe(false);
    expect(gwErr.summary).not.toContain(headerSecret);
    expect(gwErr.summary).toContain("[已隐藏]");

    const netErr = await probeModelToolCapability({
      baseURL: "https://probe.example.com/v1",
      modelId: "test-probe",
      customHeaders: { "x-custom-auth": headerSecret },
      fetchImpl: async () => { throw new TypeError(`connect failed for ${headerSecret}`); },
    });
    expect(netErr.ok).toBe(false);
    expect(netErr.summary).not.toContain(headerSecret);
    expect(netErr.summary).toContain("[已隐藏]");
  });

  describe("openai-compatible follow-up", () => {
    it.each([
      { behavior: "text", finish: "stop", status: 200, reason: undefined },
      { behavior: "tools without text", finish: "tool", status: 200, reason: "no_text_reply" },
      { behavior: "text mixed with tools", finish: "stop", status: 200, reason: "no_text_reply" },
      { behavior: "text with tool finish", finish: "tool", status: 200, reason: "no_text_reply" },
      { behavior: "whitespace", finish: "stop", status: 200, reason: "no_text_reply" },
      { behavior: "HTTP error", finish: "stop", status: 429, reason: "http_429" },
      { behavior: "gateway envelope", finish: "stop", status: 200, reason: "gateway_error" },
    ])("reports $behavior", async ({ behavior, finish, status, reason }) => {
      const calls: Array<{ body: { messages: Array<{ role: string; content: string }> }; signal: AbortSignal | null | undefined }> = [];
      let assistantEcho: object | undefined;
      const result = await probeModelToolCapability({
        baseURL: "https://probe.example.com/v1",
        modelId: "test-probe",
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as typeof calls[number]["body"];
          calls.push({ body, signal: init?.signal });
          if (calls.length === 1) {
            const nonce = /nonce="([^"]+)"/.exec(body.messages.at(-1)!.content)?.[1];
            assistantEcho = { role: "assistant", content: null, reasoning_content: "preserved", tool_calls: [{ id: "ping", type: "function", function: { name: "ping_mediary_probe", arguments: JSON.stringify({ nonce, ok: true }) } }] };
            return Response.json({ choices: [{ message: assistantEcho }] });
          }
          if (status !== 200 || behavior === "gateway envelope") {
            return Response.json({ error: { message: "upstream busy" } }, { status, headers: { "Retry-After": "0" } });
          }
          const text = behavior === "whitespace" ? "   " : behavior === "tools without text" ? "" : "The probe succeeded.";
          const callsAgain = behavior === "tools without text" || behavior === "text mixed with tools";
          return Response.json({ choices: [{
            message: { content: text, ...(callsAgain ? { tool_calls: [{ id: "again" }] } : {}) },
            finish_reason: finish === "tool" ? "tool_calls" : "stop",
          }] });
        },
      });
      expect(result.ok).toBe(reason === undefined);
      expect(result.reason).toBe(reason);
      expect(calls).toHaveLength(status === 429 ? 4 : 2);
      if (status === 429) {
        expect(result.summary).toBe("触发服务商限流（HTTP 429）：upstream busy");
        expect(calls.slice(2)).toEqual([calls[1], calls[1]]);
      }
      expect(calls[0]!.signal).toBe(calls[1]!.signal);
      expect(calls[1]!.body).toMatchObject({
        tool_choice: "auto",
        tools: [expect.any(Object)],
      });
      expect(calls[1]!.body.messages.at(-2)).toEqual(assistantEcho);
      expect(calls[1]!.body.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "ping", content: expect.stringContaining("natural-language") });
    });
  });
});

describe("createAgentModel unified Chat Completions routing", () => {
  it("routes all endpoints including Anthropic and MiniMax through OpenAI-compatible Chat Completions", () => {
    const anthropicModel = createAgentModel({
      baseURL: "https://api.anthropic.com/v1",
      modelId: "claude-sonnet-5-5",
      apiKey: "sk-ant-123",
    });
    const minimaxModel = createAgentModel({
      baseURL: "https://api.minimaxi.com/v1",
      modelId: "MiniMax-M3.1-Flash",
      apiKey: "sk-mm-123",
    });
    const deepseekModel = createAgentModel({
      baseURL: "https://api.deepseek.com/v1",
      modelId: "deepseek-flash",
      apiKey: "sk-ds-123",
    });

    expect(typeof anthropicModel).toBe("object");
    expect((anthropicModel as { provider?: string }).provider).not.toContain("anthropic");
    expect((minimaxModel as { provider?: string }).provider).not.toContain("anthropic");
    expect((deepseekModel as { provider?: string }).provider).not.toContain("anthropic");
  });

  it("forces providerSettings.name='google' and backfills missing historical thought_signature on Gemini endpoints", async () => {
    let forwardedBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (_input, init) => {
      forwardedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const { providerSettings } = createAgentProviderConfig({
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      modelId: "gemini-4-neon",
      apiKey: "AIza-test",
      providerName: "mediary-muse",
      fetch: mockFetch,
    });
    expect(providerSettings.name).toBe("google");

    // Third-party relay routing a Gemini model MUST also force `name: "google"` + signature backfill!
    const relayCfg = createAgentProviderConfig({
      baseURL: "https://openrouter.ai/api/v1",
      modelId: "google/gemini-4-neon",
      apiKey: "or-test",
      providerName: "mediary-muse",
    });
    expect(relayCfg.providerSettings.name).toBe("google");

    await providerSettings.fetch!("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": "999" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [
          // Turn 1: Real Gemini parallel tool calls — ONLY tc0 carries real signature, tc1 MUST NOT be mutated!
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "searchTmdb", arguments: "{}" },
                extra_content: { google: { thought_signature: "real_sig_abc" } },
              },
              {
                id: "call_2",
                type: "function",
                function: { name: "saveUserMemory", arguments: "{}" },
              },
            ],
          },
          // Turn 2: Historical cross-model assistant parallel tool calls with NO signature — ONLY tc0 gets sentinel!
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_3",
                type: "function",
                function: { name: "queryLibrary", arguments: "{}" },
              },
              {
                id: "call_4",
                type: "function",
                function: { name: "inspectDrivesAndQueue", arguments: "{}" },
              },
            ],
          },
        ],
      }),
    });

    const sentMsgs = forwardedBody.messages as Array<{
      tool_calls: Array<{ extra_content?: { google?: { thought_signature?: string } } }>;
    }>;
    // Turn 1 untouched: real signature preserved on tc0, parallel tc1 NOT polluted
    expect(sentMsgs[0]?.tool_calls[0]?.extra_content?.google?.thought_signature).toBe("real_sig_abc");
    expect(sentMsgs[0]?.tool_calls[1]?.extra_content).toBeUndefined();
    // Turn 2 backfilled ONLY on tc0
    expect(sentMsgs[1]?.tool_calls[0]?.extra_content?.google?.thought_signature).toBe(
      "skip_thought_signature_validator",
    );
    expect(sentMsgs[1]?.tool_calls[1]?.extra_content).toBeUndefined();
  });

  it("builds vendor-safe high reasoning providerOptions without breaking legacy models or third-party relays", () => {
    expect(
      buildReasoningProviderOptions({
        baseURL: "https://api.anthropic.com/v1",
        modelId: "claude-opus-5-5",
      }),
    ).toBeUndefined();

    expect(
      buildReasoningProviderOptions({
        baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
        modelId: "gemini-4-neon",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "high" } });

    // Vertex AI endpoint must also receive Gemini reasoningEffort
    expect(
      buildReasoningProviderOptions({
        baseURL: "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/p/locations/us-central1/endpoints/openapi",
        modelId: "gemini-4-neon",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "high" } });

    expect(
      buildReasoningProviderOptions({
        baseURL: "https://api.openai.com/v1",
        modelId: "gpt-6.2-sol",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "high" } });

    // Legacy non-reasoning OpenAI models and custom relays must receive `undefined`
    expect(
      buildReasoningProviderOptions({
        baseURL: "https://api.openai.com/v1",
        modelId: "gpt-4o",
      }),
    ).toBeUndefined();
    expect(
      buildReasoningProviderOptions({
        baseURL: "https://relay.example.com/v1",
        modelId: "claude-opus-5-5",
      }),
    ).toBeUndefined();
  });

  it("preserves status='deprecated' through fetchDistilledModelCatalog so warn_deprecated actually triggers", async () => {
    clearModelCatalogCache();
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          v: 2,
          updatedAt: "2026-11-30T00:00:00.000Z",
          count: 1,
          models: {
            "retired-flagship": {
              id: "retired-flagship",
              name: "Retired Flagship",
              provider: "openai",
              releaseDate: "2026-07-01",
              toolCall: true,
              structuredOutput: true,
              context: 256_000,
              output: 32_000,
              status: "deprecated",
            },
          },
          providerModels: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const catalog = await fetchDistilledModelCatalog({
      url: "https://proxy.example/models",
      fetchImpl: mockFetch,
    });
    const verdict = evaluateModelCapability({ modelId: "retired-flagship", catalog });
    expect(verdict.status).toBe("warn_deprecated");
    clearModelCatalogCache();
  });

  it("blocks literal 198.18.0.0/15 Fake-IP and wildcard DNS reflectors in resolveAndValidateEndpointUrl", async () => {
    const { resolveAndValidateEndpointUrl } = await import("./model-gate.js");
    const r1 = await resolveAndValidateEndpointUrl("http://198.18.0.1/v1");
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe("blocked_host");

    const r2 = await resolveAndValidateEndpointUrl("http://169.254.169.254.nip.io/v1");
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe("blocked_host");

    const r3 = await resolveAndValidateEndpointUrl("http://127.0.0.1.sslip.io/v1");
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.reason).toBe("blocked_host");

    // Public FQDN resolving to 198.18.x.x is blocked by default, and allowed ONLY when MEDIARY_ALLOW_PROXY_FAKE_IP=1
    const prev = process.env.MEDIARY_ALLOW_PROXY_FAKE_IP;
    try {
      delete process.env.MEDIARY_ALLOW_PROXY_FAKE_IP;
      const blockedByDefault = await resolveAndValidateEndpointUrl("https://api.example.com/v1", {
        lookupImpl: async () => [{ address: "198.18.42.10", family: 4 }],
      });
      expect(blockedByDefault.ok).toBe(false);

      process.env.MEDIARY_ALLOW_PROXY_FAKE_IP = "1";
      const allowedWithOptIn = await resolveAndValidateEndpointUrl("https://api.example.com/v1", {
        lookupImpl: async () => [{ address: "198.18.42.10", family: 4 }],
      });
      expect(allowedWithOptIn.ok).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.MEDIARY_ALLOW_PROXY_FAKE_IP;
      else process.env.MEDIARY_ALLOW_PROXY_FAKE_IP = prev;
    }
  });

  it("blocks loopback, RFC1918 private, CGNAT, ULA, and .local/.internal when blockPrivateAndLoopback is true", async () => {
    const { resolveAndValidateEndpointUrl } = await import("./model-gate.js");
    for (const badUrl of [
      "https://localhost/bot",
      "https://127.0.0.1/bot",
      "https://[::1]/bot",
      "https://10.0.0.5/bot",
      "https://172.16.0.9/bot",
      "https://192.168.1.20/bot",
      "https://100.64.0.5/bot",
      "https://[fc00::1]/bot",
      "https://service.local/bot",
      "https://host.docker.internal/bot",
    ]) {
      const res = await resolveAndValidateEndpointUrl(badUrl, {
        requireHttps: true,
        blockPrivateAndLoopback: true,
      });
      expect(res.ok, badUrl).toBe(false);
    }

    for (const resolvedIp of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "::1", "fc00::1", "::ffff:127.0.0.1"]) {
      const res = await resolveAndValidateEndpointUrl("https://rebind-private.example.com", {
        requireHttps: true,
        blockPrivateAndLoopback: true,
        lookupImpl: async () => [{ address: resolvedIp, family: resolvedIp.includes(":") ? 6 : 4 }],
      });
      expect(res.ok, resolvedIp).toBe(false);
    }

    const publicOk = await resolveAndValidateEndpointUrl("https://tg-proxy.example.com", {
      requireHttps: true,
      blockPrivateAndLoopback: true,
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(publicOk.ok).toBe(true);
  });

  it("never exempts .localdomain or .home.arpa under MEDIARY_ALLOW_PROXY_FAKE_IP=1", async () => {
    const { resolveAndValidateEndpointUrl } = await import("./model-gate.js");
    const prev = process.env.MEDIARY_ALLOW_PROXY_FAKE_IP;
    try {
      process.env.MEDIARY_ALLOW_PROXY_FAKE_IP = "1";
      for (const privateHost of ["https://router.localdomain/v1", "https://nas.home.arpa/v1"]) {
        const res = await resolveAndValidateEndpointUrl(privateHost, {
          lookupImpl: async () => [{ address: "198.18.0.10", family: 4 }],
        });
        expect(res.ok, privateHost).toBe(false);
        if (!res.ok) expect(res.reason).toBe("blocked_host");
      }
    } finally {
      if (prev === undefined) delete process.env.MEDIARY_ALLOW_PROXY_FAKE_IP;
      else process.env.MEDIARY_ALLOW_PROXY_FAKE_IP = prev;
    }
  });

  it("probeModelToolCapability validates DNS and routes through globalThis.fetch with redirect='error' when HTTPS_PROXY is set", async () => {
    const prevProxy = process.env.HTTPS_PROXY;
    const prevFetch = globalThis.fetch;
    try {
      process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
      let seenRedirect: RequestRedirect | undefined;
      let fetchCalls = 0;
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls += 1;
        seenRedirect = init?.redirect;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
        if (parsed.messages.length === 4) return Response.json({ choices: [{ message: { content: "The probe succeeded." } }] });
        const nonce = /nonce="([^"]+)"/.exec(parsed.messages[1]?.content ?? "")?.[1];
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      id: "call_ping",
                      type: "function",
                      function: {
                        name: "ping_mediary_probe",
                        arguments: JSON.stringify({ nonce, ok: true }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      // Blocked cloud metadata target must still be rejected BEFORE touching globalThis.fetch
      const blocked = await probeModelToolCapability({
        baseURL: "https://rebind-imds.example.com/v1",
        modelId: "deepseek-flash",
        apiKey: "sk-test",
        lookupImpl: async () => [{ address: "169.254.169.254", family: 4 }],
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.reason).toBe("blocked_host");
      expect(fetchCalls).toBe(0);

      // Valid public target under HTTPS_PROXY routes through globalThis.fetch with redirect='error'
      const ok = await probeModelToolCapability({
        baseURL: "https://api.deepseek.com/v1",
        modelId: "deepseek-flash",
        apiKey: "sk-test",
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      expect(ok.ok).toBe(true);
      expect(fetchCalls).toBe(2);
      expect(seenRedirect).toBe("error");
    } finally {
      globalThis.fetch = prevFetch;
      if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevProxy;
    }
  });

  it("createGuardedEndpointFetch blocks SSRF/private/3xx redirects and allows valid public targets", async () => {
    const { createGuardedEndpointFetch } = await import("./model-gate.js");
    const calls: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
    const innerFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), redirect: init?.redirect });
      if (String(input).includes("/redirect")) {
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const guarded = createGuardedEndpointFetch({
      requireHttps: true,
      blockPrivateAndLoopback: true,
      lookupImpl: async (host) => {
        if (host === "rebind-imds.example.com") return [{ address: "169.254.169.254", family: 4 }];
        if (host === "rebind-lan.example.com") return [{ address: "192.168.1.5", family: 4 }];
        return [{ address: "93.184.216.34", family: 4 }];
      },
      fetchImpl: innerFetch,
    });

    await expect(guarded("https://rebind-imds.example.com/v1/chat")).rejects.toThrow();
    await expect(guarded("https://rebind-lan.example.com/v1/chat")).rejects.toThrow();
    await expect(guarded("http://api.example.com/v1/chat")).rejects.toThrow();
    expect(calls).toHaveLength(0);

    await expect(guarded("https://api.example.com/redirect")).rejects.toThrow(/Redirect disallowed/i);
    expect(calls[0]?.redirect).toBe("error");

    const ok = await guarded("https://api.example.com/v1/chat");
    expect(ok.status).toBe(200);
    expect(calls[1]?.redirect).toBe("error");
  });
});
