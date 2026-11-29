/**
 * LLM Capability Gatekeeper & Live Tool-Call Probe (Server Runtime).
 *
 * Re-exports browser-safe gate predicates from `./model-gate-shared.js`, adds
 * cached Worker `/models` catalog fetching (`models` + `providerModels`), and
 * runs a real 10-second tool-call + JSON Schema probe supporting BOTH:
 *  - OpenAI-Compatible endpoints (`tool_choice: "auto"`, `max_tokens: 512` with
 *    automatic `max_completion_tokens` fallback, dual `Authorization` + `api-key`
 *    headers, HTTP 200 `{ error }` envelope unwrapping)
 *  - Native Anthropic Messages API (`x-api-key` + `anthropic-version: 2023-06-01`,
 *    `tool_choice: { type: "auto" }`, avoiding forced-tool 400 on Claude 5.x!)
 */

import {
  BUILTIN_FALLBACK_CATALOG,
  DEEPSEEK_OFFICIAL_BASE_URL,
  DEEPSEEK_OFFICIAL_MODEL_ID,
  DEFAULT_MODELS_CATALOG_URL,
  MODEL_GATE_MIN_CONTEXT,
  MODEL_GATE_MIN_RELEASE_DATE,
  evaluateModelCapability,
  isAnthropicBaseUrl,
  lookupModelInCatalog,
  normalizeLlmBaseUrl,
  type ModelCatalogItem,
  type ModelCatalogPayload,
  type ModelGateVerdict,
} from "./model-gate-shared.js";

export {
  BUILTIN_FALLBACK_CATALOG,
  DEEPSEEK_OFFICIAL_BASE_URL,
  DEEPSEEK_OFFICIAL_MODEL_ID,
  DEFAULT_MODELS_CATALOG_URL,
  MODEL_GATE_MIN_CONTEXT,
  MODEL_GATE_MIN_RELEASE_DATE,
  evaluateModelCapability,
  isAnthropicBaseUrl,
  lookupModelInCatalog,
  type ModelCatalogItem,
  type ModelCatalogPayload,
  type ModelGateVerdict,
};

export interface LiveToolProbeResult {
  ok: boolean;
  latencyMs: number;
  summary: string;
  reason?: string;
}

export interface FullDistilledModelCatalog {
  models: Record<string, ModelCatalogItem>;
  providerModels: Record<string, ModelCatalogItem[]>;
  updatedAt: string;
}

function buildFallbackProviderModels(): Record<string, ModelCatalogItem[]> {
  const byProvider: Record<string, ModelCatalogItem[]> = {};
  for (const item of Object.values(BUILTIN_FALLBACK_CATALOG)) {
    const list = byProvider[item.provider] ?? (byProvider[item.provider] = []);
    list.push(item);
  }
  for (const list of Object.values(byProvider)) {
    list.sort((a, b) => (b.releaseDate ?? "").localeCompare(a.releaseDate ?? ""));
  }
  return byProvider;
}

const CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let cachedCatalog: {
  fetchedAt: number;
  url: string;
  full: FullDistilledModelCatalog;
} | null = null;

export function clearModelCatalogCache(): void {
  cachedCatalog = null;
}

export async function fetchDistilledModelCatalogFull(options?: {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<FullDistilledModelCatalog> {
  const url =
    options?.url?.trim() ||
    process.env.MEDIA_TRACK_MODELS_CATALOG_URL?.trim() ||
    DEFAULT_MODELS_CATALOG_URL;
  const nowMs = options?.nowMs ?? Date.now();

  if (cachedCatalog && cachedCatalog.url === url && nowMs - cachedCatalog.fetchedAt < CATALOG_CACHE_TTL_MS) {
    return cachedCatalog.full;
  }

  const fallbackFull: FullDistilledModelCatalog = {
    models: { ...BUILTIN_FALLBACK_CATALOG },
    providerModels: buildFallbackProviderModels(),
    updatedAt: "2026-11-30T00:00:00.000Z",
  };

  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(options?.timeoutMs ?? 4_000),
    });
    if (!res.ok) return fallbackFull;
    const payload = (await res.json()) as Partial<ModelCatalogPayload>;
    if (!payload || typeof payload.models !== "object" || !payload.models) {
      return fallbackFull;
    }
    const mergedModels: Record<string, ModelCatalogItem> = {
      ...BUILTIN_FALLBACK_CATALOG,
      ...payload.models,
    };
    const mergedProviderModels: Record<string, ModelCatalogItem[]> = {
      ...fallbackFull.providerModels,
      ...(payload.providerModels && typeof payload.providerModels === "object" ? payload.providerModels : {}),
    };
    const full: FullDistilledModelCatalog = {
      models: mergedModels,
      providerModels: mergedProviderModels,
      updatedAt: typeof payload.updatedAt === "string" ? payload.updatedAt : fallbackFull.updatedAt,
    };
    cachedCatalog = { fetchedAt: nowMs, url, full };
    return full;
  } catch {
    return fallbackFull;
  }
}

export async function fetchDistilledModelCatalog(options?: {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<Record<string, ModelCatalogItem>> {
  const full = await fetchDistilledModelCatalogFull(options);
  return full.models;
}

function diagnoseHttpError(status: number, errText: string): string {
  const compact = errText.replace(/\s+/g, " ").trim().slice(0, 140);
  if (status === 401) {
    return "API Key 无效或已过期（HTTP 401），请核对密钥后重试。";
  }
  if (status === 403) {
    return "接口拒绝访问（HTTP 403），请检查账号权限或地区限制。";
  }
  if (status === 404) {
    return `模型名称或接口地址不存在（HTTP 404），请确认 Model ID 与 Base URL 是否匹配${compact ? `：${compact}` : ""}。`;
  }
  if (status === 429) {
    return "触发服务商限流或余额不足（HTTP 429），请检查配额或稍后重试。";
  }
  if (status >= 500) {
    return `模型服务商网关暂时异常（HTTP ${status}），请稍后重试。`;
  }
  return `接口返回 HTTP ${status}${compact ? `：${compact}` : ""}`;
}

async function probeAnthropicMessages(params: {
  base: string;
  modelId: string;
  apiKey?: string | null | undefined;
  nonce: string;
  timeoutMs: number;
  startedAt: number;
  fetchImpl: typeof fetch;
}): Promise<LiveToolProbeResult> {
  const endpoint = params.base.endsWith("/messages") ? params.base : `${params.base}/messages`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (params.apiKey?.trim()) {
    headers["x-api-key"] = params.apiKey.trim();
  }

  const res = await params.fetchImpl(endpoint, {
    method: "POST",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(params.timeoutMs),
    body: JSON.stringify({
      model: params.modelId.trim(),
      max_tokens: 512,
      temperature: 0,
      system: "You are running a connectivity self-test. Immediately invoke ping_mediary_probe with the exact nonce and ok=true.",
      messages: [
        {
          role: "user",
          content: `Call the tool ping_mediary_probe now with nonce="${params.nonce}" and ok=true. Do not reply with plain text.`,
        },
      ],
      tools: [
        {
          name: "ping_mediary_probe",
          description: "Echo nonce to verify JSON tool calling capability.",
          input_schema: {
            type: "object",
            properties: {
              nonce: { type: "string" },
              ok: { type: "boolean" },
            },
            required: ["nonce", "ok"],
            additionalProperties: false,
          },
        },
      ],
      tool_choice: { type: "auto" },
    }),
  });

  const latencyMs = Date.now() - params.startedAt;
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      latencyMs,
      summary: diagnoseHttpError(res.status, errText),
      reason: `http_${res.status}`,
    };
  }

  const body = (await res.json()) as {
    type?: string;
    error?: { message?: string; type?: string };
    content?: Array<{ type?: string; name?: string; input?: { nonce?: unknown; ok?: unknown } }>;
  };

  if (body.error) {
    return {
      ok: false,
      latencyMs,
      summary: `接口返回错误：${body.error.message ?? body.error.type ?? "未知错误"}`,
      reason: "gateway_error",
    };
  }

  const toolUse = (body.content ?? []).find((c) => c.type === "tool_use" && c.name === "ping_mediary_probe");
  if (!toolUse?.input) {
    return {
      ok: false,
      latencyMs,
      summary: "模型未按 Schema 返回工具调用（不支持可靠 function calling）",
      reason: "no_tool_call",
    };
  }
  if (toolUse.input.nonce !== params.nonce || toolUse.input.ok !== true) {
    return {
      ok: false,
      latencyMs,
      summary: "模型返回的工具参数与约束不一致，可能无法准确执行复杂指令",
      reason: "schema_mismatch",
    };
  }

  return {
    ok: true,
    latencyMs,
    summary: `原生 Anthropic 工具调用与 Schema 实测通过（${latencyMs}ms）`,
  };
}

/**
 * 10-second live tool-call + JSON Schema probe.
 * Uses `tool_choice: "auto"` + `max_tokens: 512` (with automatic `max_completion_tokens`
 * retry on reasoning models), dual `Authorization` + `api-key` headers, HTTP 200 `{ error }`
 * envelope detection, and native Anthropic Messages support.
 */
export async function probeModelToolCapability(input: {
  baseURL: string;
  modelId: string;
  apiKey?: string | null;
  protocol?: "openai-compatible" | "anthropic";
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<LiveToolProbeResult> {
  const startedAt = Date.now();
  const base = normalizeLlmBaseUrl(input.baseURL);
  if (!base) {
    return { ok: false, latencyMs: 0, summary: "缺少接口地址（Base URL）", reason: "missing_base_url" };
  }
  const timeoutMs = input.timeoutMs ?? 10_000;
  const nonce = `m2_${(startedAt % 100_000).toString(36)}`;
  const fetchImpl = input.fetchImpl ?? fetch;
  const protocol = input.protocol ?? (isAnthropicBaseUrl(base) ? "anthropic" : "openai-compatible");

  try {
    if (protocol === "anthropic") {
      return await probeAnthropicMessages({
        base,
        modelId: input.modelId,
        apiKey: input.apiKey,
        nonce,
        timeoutMs,
        startedAt,
        fetchImpl,
      });
    }

    const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const cleanKey = input.apiKey?.trim();
    if (cleanKey) {
      headers.Authorization = `Bearer ${cleanKey}`;
      // Match `agent-model.ts`: MiMo / Azure-OpenAI read `api-key` header!
      headers["api-key"] = cleanKey;
    }

    const buildOpenAiBody = (useMaxCompletionTokens: boolean) =>
      JSON.stringify({
        model: input.modelId.trim(),
        ...(useMaxCompletionTokens ? { max_completion_tokens: 512 } : { max_tokens: 512 }),
        messages: [
          {
            role: "system",
            content:
              "You are running a connectivity self-test. Immediately call ping_mediary_probe with the exact nonce and ok=true. Do not answer with text.",
          },
          {
            role: "user",
            content: `Call ping_mediary_probe with nonce="${nonce}" and ok=true.`,
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "ping_mediary_probe",
              description: "Echo nonce to verify JSON tool calling capability.",
              parameters: {
                type: "object",
                properties: {
                  nonce: { type: "string" },
                  ok: { type: "boolean" },
                },
                required: ["nonce", "ok"],
                additionalProperties: false,
              },
            },
          },
        ],
        // Use `"auto"` instead of forced tool name to avoid HTTP 400 on Claude 5.x & reasoning models!
        tool_choice: "auto",
      });

    let res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      body: buildOpenAiBody(false),
    });

    // Some reasoning models reject `max_tokens` and require `max_completion_tokens`
    if (res.status === 400) {
      const errPreview = await res.clone().text().catch(() => "");
      if (/max_tokens|max_completion_tokens/i.test(errPreview)) {
        res = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          body: buildOpenAiBody(true),
        });
      }
    }

    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        latencyMs,
        summary: diagnoseHttpError(res.status, errText),
        reason: `http_${res.status}`,
      };
    }

    const body = (await res.json()) as {
      error?: { message?: string; code?: number | string };
      choices?: Array<{
        message?: {
          tool_calls?: Array<{
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };

    if (body.error && !Array.isArray(body.choices)) {
      const code = typeof body.error.code === "number" ? body.error.code : 0;
      return {
        ok: false,
        latencyMs,
        summary: code >= 400 ? diagnoseHttpError(code, body.error.message ?? "") : `接口返回错误：${body.error.message ?? "未知错误"}`,
        reason: "gateway_error",
      };
    }

    const calls = body.choices?.[0]?.message?.tool_calls ?? [];
    const call = calls.find((c) => c.function?.name === "ping_mediary_probe");
    if (!call?.function?.arguments) {
      return {
        ok: false,
        latencyMs,
        summary: "模型未按 Schema 返回工具调用（不支持可靠 function calling）",
        reason: "no_tool_call",
      };
    }

    let parsedArgs: { nonce?: unknown; ok?: unknown };
    try {
      parsedArgs = JSON.parse(call.function.arguments) as { nonce?: unknown; ok?: unknown };
    } catch {
      return {
        ok: false,
        latencyMs,
        summary: "模型返回的工具参数不是合法 JSON",
        reason: "invalid_tool_json",
      };
    }

    if (parsedArgs.nonce !== nonce || parsedArgs.ok !== true) {
      return {
        ok: false,
        latencyMs,
        summary: "模型返回的工具参数与约束不一致，可能无法准确执行复杂指令",
        reason: "schema_mismatch",
      };
    }

    return {
      ok: true,
      latencyMs,
      summary: `连通与工具调用实测通过（${latencyMs}ms）`,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      latencyMs,
      summary: isTimeout
        ? `能力探针超时（>${Math.round(timeoutMs / 1000)} 秒），模型响应过慢或网络/代理不通`
        : `连接失败（请检查网络、代理或接口地址）：${error instanceof Error ? error.message : String(error)}`,
      reason: isTimeout ? "timeout" : "network",
    };
  }
}
