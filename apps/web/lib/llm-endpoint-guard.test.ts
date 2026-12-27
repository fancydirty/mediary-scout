import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPinnedEndpointFetch,
  cueEndpointScope,
  setLlmEndpointTestHooksForTests,
  validatePushChannelInput,
} from "./llm-endpoint-guard";

describe("serverchan SendKey validation", () => {
  it("rejects whitespace and URL path/query/fragment injection characters", async () => {
    for (const value of ["bad key", "bad\tkey", "a/b", "a..b", "a?b", "a#b"]) {
      expect(await validatePushChannelInput("serverchan", value, { isOwner: true, strictDns: true })).toMatchObject({ ok: false });
    }
  });
  it("rejects traversal, encoding, slash, backslash, query and fragment injection", async () => {
    for (const value of ["%2e%2e\\admin", "../admin", "a/b", "a\\b", "a%2fb", "a?b", "a#b"]) {
      expect(await validatePushChannelInput("serverchan", value, { isOwner: true, strictDns: true })).toMatchObject({ ok: false });
    }
  });
  it("accepts valid SCT keys and an empty optional value", async () => {
    expect(await validatePushChannelInput("serverchan", "SCT_Abc-123", { isOwner: false, strictDns: true })).toEqual({ ok: true });
    expect(await validatePushChannelInput("serverchan", "", { isOwner: false, strictDns: true })).toEqual({ ok: true });
  });
});

describe("createPinnedEndpointFetch Request preservation", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    setLlmEndpointTestHooksForTests(null);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("preserves Request method, headers, body, and signal on the outbound proxy branch", async () => {
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    try {
      process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
      setLlmEndpointTestHooksForTests(null);

      let capturedInput: RequestInfo | URL | undefined;
      let capturedRedirect: RequestRedirect | undefined;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedInput = input;
        capturedRedirect = init?.redirect;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch;

      const pinnedFetch = createPinnedEndpointFetch({
        allowedOriginUrl: "https://api.example.com",
        requireHttps: true,
        blockPrivateAndLoopback: true,
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      const ac = new AbortController();
      const req = new Request("https://api.example.com/v1/notify", {
        method: "POST",
        headers: { authorization: "Bearer proxy-secret", "content-type": "application/json" },
        body: JSON.stringify({ title: "proxy-body" }),
        signal: ac.signal,
      });

      const res = await pinnedFetch(req);
      expect(res.status).toBe(200);
      expect(capturedRedirect).toBe("error");
      expect(capturedInput).toBeInstanceOf(Request);
      const passedReq = capturedInput as Request;
      expect(passedReq.method).toBe("POST");
      expect(passedReq.headers.get("authorization")).toBe("Bearer proxy-secret");
      expect(passedReq.signal.aborted).toBe(false);
      ac.abort("proxy-abort");
      expect(passedReq.signal.aborted).toBe(true);
      expect(passedReq.signal.reason).toBe("proxy-abort");
      expect(await passedReq.text()).toBe('{"title":"proxy-body"}');
    } finally {
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttpsProxy;
    }
  });

  it("aborts promptly while materializing a stalled stream request body", async () => {
    const prevHttp = process.env.HTTP_PROXY;
    const prevHttps = process.env.HTTPS_PROXY;
    const prevHttpLower = process.env.http_proxy;
    const prevHttpsLower = process.env.https_proxy;
    try {
      delete process.env.HTTP_PROXY;
      delete process.env.HTTPS_PROXY;
      delete process.env.http_proxy;
      delete process.env.https_proxy;
      const guarded = createPinnedEndpointFetch({
        allowedOriginUrl: "https://api.example.com",
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      const controller = new AbortController();
      const body = new ReadableStream<Uint8Array>({ pull() { return new Promise<void>(() => undefined); } });
      const started = Date.now();
      const pending = guarded("https://api.example.com/v1/chat", {
        method: "POST",
        body,
        signal: controller.signal,
        // Node fetch requires duplex for streaming bodies; serialization should finish before dispatch.
        duplex: "half",
      } as RequestInit);
      setTimeout(() => controller.abort(new Error("body-aborted")), 20);
      await expect(pending).rejects.toThrow("body-aborted");
      expect(Date.now() - started).toBeLessThan(100);
    } finally {
      setLlmEndpointTestHooksForTests(null);
      if (prevHttp !== undefined) process.env.HTTP_PROXY = prevHttp;
      if (prevHttps !== undefined) process.env.HTTPS_PROXY = prevHttps;
      if (prevHttpLower !== undefined) process.env.http_proxy = prevHttpLower;
      if (prevHttpsLower !== undefined) process.env.https_proxy = prevHttpsLower;
    }
  });

  it("preserves Request method, headers, body, and signal on the direct pinned branch", async () => {
    const prevHttp = process.env.HTTP_PROXY;
    const prevHttps = process.env.HTTPS_PROXY;
    const prevHttpLower = process.env.http_proxy;
    const prevHttpsLower = process.env.https_proxy;
    try {
      delete process.env.HTTP_PROXY;
      delete process.env.HTTPS_PROXY;
      delete process.env.http_proxy;
      delete process.env.https_proxy;

      let seenMethod = "";
      let seenAuth = "";
      let seenBody = "";
      let seenSignal: AbortSignal | null | undefined;
      setLlmEndpointTestHooksForTests({
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async (_url, init) => {
          seenMethod = init?.method ?? "";
          seenAuth = new Headers(init?.headers).get("authorization") ?? "";
          seenBody =
            typeof init?.body === "string"
              ? init.body
              : init?.body instanceof Uint8Array
                ? new TextDecoder().decode(init.body)
                : "";
          seenSignal = init?.signal;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      const pinnedFetch = createPinnedEndpointFetch({
        allowedOriginUrl: "https://api.example.com",
        requireHttps: true,
        blockPrivateAndLoopback: true,
      });
      const ac = new AbortController();
      const req = new Request("https://api.example.com/v1/notify", {
        method: "POST",
        headers: { authorization: "Bearer direct-secret", "content-type": "application/json" },
        body: JSON.stringify({ title: "direct-body" }),
        signal: ac.signal,
      });

      const res = await pinnedFetch(req);
      expect(res.status).toBe(200);
      expect(seenMethod).toBe("POST");
      expect(seenAuth).toBe("Bearer direct-secret");
      expect(seenBody).toBe('{"title":"direct-body"}');
      expect(seenSignal?.aborted).toBe(false);
      ac.abort("direct-abort");
      expect(seenSignal?.aborted).toBe(true);
      expect(seenSignal?.reason).toBe("direct-abort");
    } finally {
      if (prevHttp !== undefined) process.env.HTTP_PROXY = prevHttp;
      if (prevHttps !== undefined) process.env.HTTPS_PROXY = prevHttps;
      if (prevHttpLower !== undefined) process.env.http_proxy = prevHttpLower;
      if (prevHttpsLower !== undefined) process.env.https_proxy = prevHttpsLower;
    }
  });
});

it("classifies malformed model URLs as unsupported without confusing them with LAN endpoints", async () => {
  for (const raw of ["", "invalid", "http://", "ftp://models.example.com", "https://example.com:invalid/v1", "http:127.0.0.1/v1", "http://0.0.0.0/v1", "http://169.254.169.254/v1"]) {
    expect(await cueEndpointScope(raw)).toBe("unsupported");
  }
  expect(await cueEndpointScope("http://192.168.1.12:11434/v1")).toBe("private");
});

it("distinguishes permanently blocked DNS addresses from transient lookup failures", async () => {
  try {
    setLlmEndpointTestHooksForTests({ lookupImpl: async () => [{ address: "169.254.169.254", family: 4 }] });
    expect(await cueEndpointScope("https://relay.example.com/v1")).toBe("unsupported");
    setLlmEndpointTestHooksForTests({ lookupImpl: async () => [] });
    expect(await cueEndpointScope("https://relay.example.com/v1")).toBe("unknown");
    expect(await cueEndpointScope("http://relay.example.com/v1")).toBe("unsupported");
  } finally { setLlmEndpointTestHooksForTests(null); }
});

it("preserves a prevalidated invalid_url result even for a LAN literal", async () => {
  expect(await cueEndpointScope("http://192.168.1.12/v1", { ok: false, reason: "invalid_url", error: "invalid" })).toBe("unsupported");
});
