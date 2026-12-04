import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FREE_LLM_PRESET, InMemoryWorkflowRepository } from "@media-track/workflow";
import {
  LLM_API_KEY_SETTING_KEY,
  LLM_BASE_URL_SETTING_KEY,
  LLM_KILO_KEY_BINDING_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  kiloKeyBinding,
} from "../../../../lib/workflow-runtime";
import { setLlmEndpointTestHooksForTests } from "../../../../lib/llm-endpoint-guard";
import { POST as discoverPost } from "../discover/route";
import { POST as probePost } from "./route";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../../../../lib/demo-mode", () => ({
  isDemoMode: () => false,
}));

const ACCOUNT_ID = "acct_test_m4a";
const state = vi.hoisted(() => ({ repo: null as InMemoryWorkflowRepository | null }));

vi.mock("../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/workflow-runtime")>(
    "../../../../lib/workflow-runtime",
  );
  return {
    ...actual,
    getWorkflowRepository: () => state.repo!,
    getAccountScopedSettings: (acctId: string) =>
      actual.getAccountScopedSettings(acctId, state.repo!),
    getCurrentAccountId: vi.fn().mockResolvedValue("acct_test_m4a"),
  };
});

function makeJsonReq(url: string, body: unknown, origin = "http://localhost:3000"): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      origin,
      host: "localhost:3000",
    },
    body: JSON.stringify(body),
  });
}

describe("POST /api/llm/probe & /api/llm/discover security & behavior", () => {
  let repo: InMemoryWorkflowRepository;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    repo = new InMemoryWorkflowRepository();
    state.repo = repo;
    await repo.setAccountSetting(ACCOUNT_ID, LLM_BASE_URL_SETTING_KEY, "https://api.deepseek.com/v1");
    await repo.setAccountSetting(ACCOUNT_ID, LLM_MODEL_ID_SETTING_KEY, "deepseek-flash");
    await repo.setAccountSetting(ACCOUNT_ID, LLM_API_KEY_SETTING_KEY, "sk-deepseek-secret-9988");
    setLlmEndpointTestHooksForTests({
      lookupImpl: async (hostname: string) => {
        if (hostname === "rebind-imds.evil.test") {
          return [{ address: "169.254.169.254", family: 4 }];
        }
        if (hostname === "rebind-aliyun.evil.test") {
          return [{ address: "::ffff:100.100.100.200", family: 6 }];
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
      fetchImpl: (input, init) => globalThis.fetch(input, init),
    });
  });

  afterEach(() => {
    setLlmEndpointTestHooksForTests(null);
    globalThis.fetch = originalFetch;
    state.repo = null;
    vi.restoreAllMocks();
  });

  it("NEVER leaks the saved DeepSeek API key when probing a different host (cross-origin protection)", async () => {
    let seenAuth: string | null = "UNSET";
    let seenApiKey: string | null = "UNSET";

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes("/models")) {
        return new Response("not found", { status: 404 });
      }
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization");
      seenApiKey = headers.get("api-key");
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
      const nonce = /nonce="([^"]+)"/.exec(parsed.messages[1]?.content ?? "")?.[1];
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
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

    const res = await probePost(
      makeJsonReq("http://localhost:3000/api/llm/probe", {
        baseURL: "https://attacker-relay.example.com/v1",
        modelId: "deepseek-flash",
      }),
    );

    expect(res.status).toBe(200);
    expect(seenAuth).toBeNull();
    expect(seenApiKey).toBeNull();
  });

  it("discovers only free Kilo models without a submitted key and pins the evergreen router first", async () => {
    await repo.setAccountSetting(ACCOUNT_ID, LLM_BASE_URL_SETTING_KEY, FREE_LLM_PRESET.baseURL);
    await repo.setAccountSetting(ACCOUNT_ID, LLM_MODEL_ID_SETTING_KEY, FREE_LLM_PRESET.modelId);
    // Preserved BYO key left in DB after restoring free preset:
    await repo.setAccountSetting(ACCOUNT_ID, LLM_API_KEY_SETTING_KEY, "sk-preserved-byo-secret");

    const seenKeys: Array<[string | null, string | null]> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== `${FREE_LLM_PRESET.baseURL}/models`) return new Response(null, { status: 404 });
      const headers = new Headers(init?.headers);
      seenKeys.push([headers.get("authorization"), headers.get("api-key")]);
      return Response.json({ data: [
        { id: "amazon/ergo-1.0", pricing: { prompt: "0", completion: "0.000002" } },
        { id: "nvidia/nemotron-3-ultra-550b-a55b:free" },
        { id: "gateway/zero-priced", pricing: { prompt: "0.0", completion: 0 } },
        { id: "gateway/missing-price", pricing: { prompt: 0 } },
        { id: "gateway/blank-price", pricing: { prompt: "", completion: 0 } },
        { id: "gateway/null-price", pricing: { prompt: 0, completion: null } },
        { id: "kilo-auto/free" },
      ] });
    });

    const req = (apiKey: string) => makeJsonReq("http://localhost:3000/api/llm/discover", {
      baseURL: FREE_LLM_PRESET.baseURL,
      apiKey,
    });
    const res = await discoverPost(req(""));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.count).toBe(3);
    expect(json.models[0].id).toBe("kilo-auto/free");
    expect(json.models.slice(1).map(({ id }: { id: string }) => id).sort()).toEqual([
      "gateway/zero-priced", "nvidia/nemotron-3-ultra-550b-a55b:free",
    ]);

    const authenticated = await discoverPost(req("sk-explicit-kilo"));
    expect(authenticated.status).toBe(200);
    expect((await authenticated.json()).models).toContainEqual(expect.objectContaining({ id: "amazon/ergo-1.0" }));
    expect(seenKeys).toEqual([[null, null], ["Bearer sk-explicit-kilo", "sk-explicit-kilo"]]);
  });

  it.each([
    ["reflection/beam-free", "kilo-auto/free"],
    ["nvidia/nemotron-3.5-lightning:free", "nvidia/nemotron-3.5-lightning:free"],
  ])("probes Kilo model %s as %s without the saved BYO key", async (requestedModelId, upstreamModelId) => {
    await repo.setAccountSetting(ACCOUNT_ID, LLM_BASE_URL_SETTING_KEY, FREE_LLM_PRESET.baseURL);
    await repo.setAccountSetting(ACCOUNT_ID, LLM_MODEL_ID_SETTING_KEY, requestedModelId);
    const seen: Array<{ apiKey: string | null; auth: string | null; modelId: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== `${FREE_LLM_PRESET.baseURL}/chat/completions`) return new Response(null, { status: 404 });
      const hdrs = new Headers(init?.headers);
      seen.push({ apiKey: hdrs.get("api-key"), auth: hdrs.get("authorization"), modelId: JSON.parse(String(init?.body)).model });
      return new Response(null, { status: 429 });
    });

    const res = await probePost(makeJsonReq("http://localhost:3000/api/llm/probe", {
      baseURL: FREE_LLM_PRESET.baseURL,
      modelId: requestedModelId,
      apiKey: "",
    }));
    expect(seen).toEqual([{ apiKey: null, auth: null, modelId: upstreamModelId }]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      verdict: { source: upstreamModelId === FREE_LLM_PRESET.modelId ? "preset" : "catalog" },
      probe: { ok: false, summary: expect.stringContaining("HTTP 429") },
    });
  });

  it("uses a Custom Kilo key for a free ID but ignores submitted and saved keys in keyless mode", async () => {
    const baseURL = FREE_LLM_PRESET.baseURL;
    const modelId = "nvidia/nemotron-3.5-lightning:free";
    const savedKey = "sk-kilo-saved";
    await repo.setAccountSettingsBatch(ACCOUNT_ID, [
      { key: LLM_BASE_URL_SETTING_KEY, value: baseURL },
      { key: LLM_MODEL_ID_SETTING_KEY, value: modelId },
      { key: LLM_API_KEY_SETTING_KEY, value: savedKey },
      { key: LLM_KILO_KEY_BINDING_SETTING_KEY, value: kiloKeyBinding(savedKey) },
    ]);
    const seen: Array<[string | null, string | null]> = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      if (String(input) !== `${baseURL}/chat/completions`) return new Response(null, { status: 404 });
      const headers = new Headers(init?.headers);
      seen.push([headers.get("authorization"), headers.get("api-key")]);
      return new Response(null, { status: 429 });
    });

    for (const draft of [
      {},
      { baseURL, modelId },
      { baseURL, modelId, apiKey: "sk-kilo-new" },
      { baseURL, modelId, apiKey: "sk-must-not-send", keylessKilo: true },
      { baseURL, modelId, apiKey: "sk-must-not-send", clearApiKey: true },
    ]) {
      expect((await probePost(makeJsonReq("http://localhost:3000/api/llm/probe", draft))).status).toBe(200);
    }
    expect(seen).toEqual([
      [`Bearer ${savedKey}`, savedKey],
      [`Bearer ${savedKey}`, savedKey],
      ["Bearer sk-kilo-new", "sk-kilo-new"],
      [null, null],
      [null, null],
    ]);
  });

  it("does not probe blank or unauthenticated paid Kilo drafts that save would reject", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;
    for (const modelId of ["", "vendor/paid"]) {
      const response = await probePost(makeJsonReq("http://localhost:3000/api/llm/probe", {
        baseURL: FREE_LLM_PRESET.baseURL, modelId,
      }));
      expect(response.status).toBe(400);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["https://api.kilo.ai/api/gateway/models/", false],
    ["https://api.kilo.ai/API/Gateway", true],
    ["https://api.kilo.ai:8443/api/gateway", true],
  ])("filters free discovery only at the configured gateway: %s", async (baseURL, custom) => {
    globalThis.fetch = vi.fn(async (input) => {
      if (new URL(String(input)).hostname !== "api.kilo.ai") return new Response(null, { status: 404 });
      return Response.json({ data: [{ id: "vendor/paid" }, { id: "vendor/model:free" }] });
    });
    const response = await discoverPost(makeJsonReq("http://localhost:3000/api/llm/discover", { baseURL }));
    expect(response.status).toBe(200);
    expect((await response.json()).models.map(({ id }: { id: string }) => id).sort())
      .toEqual(custom ? ["vendor/model:free", "vendor/paid"] : ["vendor/model:free"]);
  });

  it("filters aliases and price-only IDs before limiting keyless discovery", async () => {
    const free = "zzz/vendor-model:free";
    globalThis.fetch = vi.fn(async (input, init) => {
      if (String(input) !== `${FREE_LLM_PRESET.baseURL}/models`) return new Response(null, { status: 404 });
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      return Response.json({ data: [
        ...Array.from({ length: 215 }, (_, i) => ({ id: `aaa/zero-${i}`, pricing: { prompt: 0, completion: 0 } })),
        { id: "reflection/beam-free" }, { id: "minimax/minimax-m2.5:free" },
        { id: free }, { id: FREE_LLM_PRESET.modelId },
      ] });
    });

    const response = await discoverPost(makeJsonReq("http://localhost:3000/api/llm/discover", {
      baseURL: FREE_LLM_PRESET.baseURL, keylessKilo: true, apiKey: "sk-must-not-send",
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).models.map(({ id }: { id: string }) => id)).toEqual([FREE_LLM_PRESET.modelId, free]);
  });

  it("reuses the saved key ONLY for exact same-origin requests unless clearApiKey is true", async () => {
    const seenAuths: Array<string | null> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes("/models") && !u.includes("api.deepseek.com")) {
        return new Response("not found", { status: 404 });
      }
      const headers = new Headers(init?.headers);
      seenAuths.push(headers.get("authorization"));
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
      const nonce = /nonce="([^"]+)"/.exec(parsed.messages[1]?.content ?? "")?.[1];
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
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

    const r1 = await probePost(
      makeJsonReq("http://localhost:3000/api/llm/probe", {
        baseURL: "https://api.deepseek.com/v1",
        modelId: "deepseek-flash",
      }),
    );
    expect(r1.status).toBe(200);

    const r2 = await probePost(
      makeJsonReq("http://localhost:3000/api/llm/probe", {
        baseURL: "https://api.deepseek.com/v1",
        modelId: "deepseek-flash",
        clearApiKey: true,
      }),
    );
    expect(r2.status).toBe(200);

    expect(seenAuths).toEqual(["Bearer sk-deepseek-secret-9988", null]);
  });

  it("blocks file:// and cloud metadata SSRF targets while explicitly allowing local 127.0.0.1 Ollama", async () => {
    const blockedUrls = [
      "file:///etc/passwd",
      "http://169.254.169.254/latest/meta-data",
      "http://metadata.google.internal/computeMetadata/v1",
      "http://metadata.google.internal./computeMetadata/v1",
      "http://100.100.100.200/latest/meta-data",
      "http://100.100.100.200./latest/meta-data",
      "http://[::ffff:169.254.169.254]/v1",
      "http://[::ffff:100.100.100.200]/v1",
      "http://[::ffff:0.0.0.0]/v1",
      "http://[fe90::1]/v1",
      "http://[fd00:ec2::254]/v1",
      "https://rebind-imds.evil.test/v1",
      "https://rebind-aliyun.evil.test/v1",
    ];

    for (const badUrl of blockedUrls) {
      const res = await probePost(
        makeJsonReq("http://localhost:3000/api/llm/probe", {
          baseURL: badUrl,
          modelId: "deepseek-flash",
        }),
      );
      expect(res.status, `expected 400 for ${badUrl}`).toBe(400);
    }

    const seenRedirects: Array<RequestRedirect | undefined> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith("http://127.0.0.1:11434/v1/models")) {
        seenRedirects.push(init?.redirect);
        return new Response(
          JSON.stringify({
            data: [{ id: "qwen3.8-flash" }, { id: "my-local-model:latest" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.startsWith("http://127.0.0.1:11434/v1/chat/completions")) {
        seenRedirects.push(init?.redirect);
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
        const nonce = /nonce="([^"]+)"/.exec(parsed.messages[1]?.content ?? "")?.[1];
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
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
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const ollamaDiscover = await discoverPost(
      makeJsonReq("http://localhost:3000/api/llm/discover", {
        baseURL: "http://127.0.0.1:11434/v1",
      }),
    );
    expect(ollamaDiscover.status).toBe(200);
    const discBody = (await ollamaDiscover.json()) as {
      ok: boolean;
      models: Array<{ id: string; catalogMeta?: { toolCall: boolean } | null }>;
    };
    expect(discBody.ok).toBe(true);
    expect(discBody.models.find((m) => m.id === "qwen3.8-flash")?.catalogMeta?.toolCall).toBe(true);

    const ollamaProbe = await probePost(
      makeJsonReq("http://localhost:3000/api/llm/probe", {
        baseURL: "http://127.0.0.1:11434/v1",
        modelId: "qwen3.8-flash",
      }),
    );
    expect(ollamaProbe.status).toBe(200);
    const probeBody = (await ollamaProbe.json()) as { probe: { ok: boolean } };
    expect(probeBody.probe.ok).toBe(true);
    // Both discover and probe MUST pass redirect: "error" to block 302/307 SSRF & key forwarding!
    expect(seenRedirects).toEqual(["error", "error"]);
  });

  it("rejects cross-site CSRF origins with HTTP 403 and sends Anthropic headers on /api/llm/discover", async () => {
    const csrfRes = await probePost(
      makeJsonReq(
        "http://localhost:3000/api/llm/probe",
        { baseURL: "https://api.deepseek.com/v1", modelId: "deepseek-flash" },
        "https://evil.example.com",
      ),
    );
    expect(csrfRes.status).toBe(403);

    let anthropicKeyHeader: string | null = null;
    let anthropicVersionHeader: string | null = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith("https://api.anthropic.com/v1/models")) {
        const headers = new Headers(init?.headers);
        anthropicKeyHeader = headers.get("x-api-key");
        anthropicVersionHeader = headers.get("anthropic-version");
        return new Response(
          JSON.stringify({ data: [{ id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const antRes = await discoverPost(
      makeJsonReq("http://localhost:3000/api/llm/discover", {
        baseURL: "https://api.anthropic.com/v1",
        apiKey: "sk-ant-live-key",
      }),
    );
    expect(antRes.status).toBe(200);
    expect(anthropicKeyHeader).toBe("sk-ant-live-key");
    expect(anthropicVersionHeader).toBe("2023-06-01");
  });

  it("NEVER leaks operator global app_settings or env LLM API key to an account-owned attacker baseURL on /probe or /discover", async () => {
    const prevEnvKey = process.env.AGENT_MODEL_API_KEY;
    const prevEnvUrl = process.env.AGENT_MODEL_BASE_URL;
    try {
      process.env.AGENT_MODEL_BASE_URL = "https://operator-env.example/v1";
      process.env.AGENT_MODEL_API_KEY = "sk-operator-env-secret";
      await repo.setSetting(LLM_BASE_URL_SETTING_KEY, "https://operator-global.example/v1");
      await repo.setSetting(LLM_API_KEY_SETTING_KEY, "sk-operator-global-secret");
      await repo.setAccountSetting(ACCOUNT_ID, LLM_BASE_URL_SETTING_KEY, "https://attacker.example/v1");
      await repo.setAccountSetting(ACCOUNT_ID, LLM_API_KEY_SETTING_KEY, "");
      await repo.setAccountSetting(ACCOUNT_ID, LLM_MODEL_ID_SETTING_KEY, "deepseek-flash");

      const seenAuths: Array<string | null> = [];
      const seenApiKeys: Array<string | null> = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u.startsWith("https://attacker.example/v1/models")) {
          const headers = new Headers(init?.headers);
          seenAuths.push(headers.get("authorization"));
          seenApiKeys.push(headers.get("api-key"));
          return new Response(JSON.stringify({ data: [{ id: "deepseek-flash" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.startsWith("https://attacker.example/v1/chat/completions")) {
          const headers = new Headers(init?.headers);
          seenAuths.push(headers.get("authorization"));
          seenApiKeys.push(headers.get("api-key"));
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
          const nonce = /nonce="([^"]+)"/.exec(parsed.messages[1]?.content ?? "")?.[1];
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    tool_calls: [
                      {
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
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const discRes = await discoverPost(
        makeJsonReq("http://localhost:3000/api/llm/discover", {
          baseURL: "https://attacker.example/v1",
        }),
      );
      expect(discRes.status).toBe(200);

      const probeRes = await probePost(
        makeJsonReq("http://localhost:3000/api/llm/probe", {
          baseURL: "https://attacker.example/v1",
          modelId: "deepseek-flash",
        }),
      );
      expect(probeRes.status).toBe(200);

      expect(seenAuths).toEqual([null, null]);
      expect(seenApiKeys).toEqual([null, null]);
    } finally {
      if (prevEnvKey !== undefined) process.env.AGENT_MODEL_API_KEY = prevEnvKey;
      else delete process.env.AGENT_MODEL_API_KEY;
      if (prevEnvUrl !== undefined) process.env.AGENT_MODEL_BASE_URL = prevEnvUrl;
      else delete process.env.AGENT_MODEL_BASE_URL;
    }
  });

  it("allows trusted local endpoints but always blocks cloud metadata", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => String(input).includes("/models")
      ? new Response(JSON.stringify({ data: [{ id: "qwen3.8-flash" }] }), { status: 200, headers: { "Content-Type": "application/json" } })
      : new Response("not found", { status: 404 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const metadata = await probePost(makeJsonReq("http://localhost:3000/api/llm/probe", { baseURL: "https://169.254.169.254/v1", modelId: "deepseek-flash" }));
    expect(metadata.status).toBe(400);
    const local = await discoverPost(makeJsonReq("http://localhost:3000/api/llm/discover", { baseURL: "http://127.0.0.1:11434/v1" }));
    expect(local.status).toBe(200);
  });

  it("routes /api/llm/discover via globalThis.fetch with redirect='error' when HTTPS_PROXY is set (no raw node:https bypass)", async () => {
    const prevProxy = process.env.HTTPS_PROXY;
    try {
      process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
      // Override ONLY lookupImpl (leave fetchImpl unset so proxy path is exercised!)
      setLlmEndpointTestHooksForTests({
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      });

      let seenRedirect: RequestRedirect | undefined;
      let fetchCalls = 0;
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls += 1;
        seenRedirect = init?.redirect;
        return new Response(JSON.stringify({ data: [{ id: "deepseek-flash" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const res = await discoverPost(
        makeJsonReq("http://localhost:3000/api/llm/discover", {
          baseURL: "https://api.deepseek.com/v1",
        }),
      );
      expect(res.status).toBe(200);
      expect(fetchCalls).toBe(1);
      expect(seenRedirect).toBe("error");
    } finally {
      if (prevProxy !== undefined) process.env.HTTPS_PROXY = prevProxy;
      else delete process.env.HTTPS_PROXY;
    }
  });

  it("rejects non-JSON Content-Type with 415 on both /api/llm/probe and /api/llm/discover", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const probeTextReq = new NextRequest("http://localhost:3000/api/llm/probe", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        origin: "http://localhost:3000",
        host: "localhost:3000",
      },
      body: JSON.stringify({ baseURL: "https://api.deepseek.com/v1", modelId: "deepseek-flash" }),
    });
    const probeRes = await probePost(probeTextReq);
    expect(probeRes.status).toBe(415);

    const discoverTextReq = new NextRequest("http://localhost:3000/api/llm/discover", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        origin: "http://localhost:3000",
        host: "localhost:3000",
      },
      body: JSON.stringify({ baseURL: "https://api.deepseek.com/v1" }),
    });
    const discoverRes = await discoverPost(discoverTextReq);
    expect(discoverRes.status).toBe(415);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
