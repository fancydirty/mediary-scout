import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible, type OpenAICompatibleProviderSettings } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { isPrivateOrReservedIp } from "./safe-external-url.js";
import {
  createGuardedEndpointFetch,
  validateEndpointUrlStatic,
  type LlmDnsLookup,
} from "./model-gate.js";
import {
  ANTHROPIC_API_VERSION,
  CLAUDE_CODE_WIRE_USER_AGENT,
  CLAUDE_CODE_WIRE_X_APP,
  FREE_LLM_PRESET,
  isAnthropicBaseUrl,
  isFreeLlmPreset,
  isKimiCodingBaseUrl,
  normalizeKiloModelId,
  normalizeLlmBaseUrl,
} from "./model-gate-shared.js";

export {
  ANTHROPIC_API_VERSION,
  CLAUDE_CODE_WIRE_USER_AGENT,
  CLAUDE_CODE_WIRE_X_APP,
  FREE_LLM_PRESET,
  isAnthropicBaseUrl,
  isFreeLlmPreset,
  isKimiCodingBaseUrl,
  normalizeLlmBaseUrl,
};

/**
 * The live acquisition agent model factory — a bare OpenAI-compatible
 * LanguageModel that drives the V2 sandbox tool-loop. This was lost in Phase 8
 * (764ae19) when the dead structured-output agent (`ai-sdk-agent.ts`) was deleted
 * wholesale; but the FACTORY is live — `apps/web`'s `getAgentModel` resolves the
 * effective config itself (resolveAgentModelConfig: DB → env → FREE_LLM_PRESET)
 * and builds the model with `createAgentModel(resolved)`; the env factory
 * (createAgentModelFromEnv) mainly serves callers that read env directly — the
 * worker/CLI paths and the §6a interrogation scripts. Restored here as a focused,
 * dependency-light module (no dead agent attached).
 *
 * BYO + model-AGNOSTIC (issue #49): the self-hoster supplies their own
 * OpenAI-compatible endpoint (Settings → AI 模型 / env). For EXPLICIT config
 * `baseURL` + `modelId` are REQUIRED — the factory invents no endpoint of its
 * own. `apiKey` is OPTIONAL: cloud services need it (sent as the `api-key`
 * header); keyless local LLMs (ollama / LM Studio) legitimately omit it.
 *
 * 出厂免费预设（FREE_LLM_PRESET，Kilo Code 公共免费池）：env 三键全空时
 * createAgentModelFromEnv 回落该预设，未配置的自部署实例开箱即用。这取代了
 * 旧的「绝不给默认值」设计（issue #49 反对的是 *静默* 作者默认）：出厂值是
 * 知情显式的 —— 设置页可见、可改、可一键换回，免费档失败文案会点名 Kilo。
 *
 * A bare model (no `response_format`) is all the V2 agent needs — it uses the AI
 * SDK tool-loop with zod inputSchemas, never structured output.
 */

const DEFAULT_PROVIDER_NAME = "agent-model";

export interface AgentModelSsrfPolicy {
  requireHttps?: boolean;
  blockPrivateAndLoopback?: boolean;
  lookupImpl?: LlmDnsLookup;
  expectedScope?: "private" | "public";
}

export interface AgentModelRoute {
  baseURL: string;
  modelId: string;
  protocol: "anthropic" | "openai-compatible";
  apiKey?: string;
}
export interface AgentModelOptions {
  protocol?: AgentModelRoute["protocol"];
  fallback?: Readonly<AgentModelRoute & { scope: "private" | "public" }>;
  apiKey?: string;
  baseURL?: string;
  modelId?: string;
  providerName?: string;
  fetch?: typeof fetch;
  fetchImpl?: typeof fetch;
  ssrfPolicy?: AgentModelSsrfPolicy;
}

export type AgentModelConfig = AgentModelOptions;

/**
 * 部分 OpenAI 兼容网关（如 Kilo Code 代理背后的 OpenRouter/NVIDIA 免费池）在
 * 上游临时过载或故障时，会返回外层 `HTTP 200 OK`，但 JSON 响应体不是
 * `{ choices: [...] }` 而是 `{ error: { message, code: 503, ... } }`。
 *
 * 这会让 `@ai-sdk/provider-utils` 的 `postToApi` 因为 `response.ok === true`
 * 走入 `successfulResponseHandler`，对 `choices` 的 Zod 校验失败后抛出
 * `APICallError({ message: "Invalid JSON response", statusCode: 200, isRetryable: false })`：
 *  1. `isRetryable: false` 让 AI SDK 内置的单步指数退避重试（`maxRetries: 2`）
 *     完全失效，Agent 跑在半途遇到一次 1 秒的 503 抖动就整轮崩掉；
 *  2. 真实的 `error.message` 被藏进 `responseBody`，外层只剩不知所云的
 *     `"Invalid JSON response"`。
 *
 * 这里在 fetch 层把这种「HTTP 2xx 假成功、实为顶层 `{ error }` 信封且无
 * `choices`」的 JSON 响应还原成真实的非 2xx HTTP 状态码（优先取信封里的
 * 400..599 数值 code，否则映射为 502 Bad Gateway），交回 AI SDK 原生的
 * `failedResponseHandler` 解析出可读 message 并按 `statusCode` 自动单步重试。
 */
function extractEmbeddedErrorStatus(parsed: unknown): number | "unknown" | null {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if ("choices" in record && Array.isArray(record["choices"])) {
    return null;
  }
  const err = record["error"];
  if (err === null || typeof err !== "object" || Array.isArray(err)) {
    return null;
  }
  const errRecord = err as Record<string, unknown>;
  if (typeof errRecord["message"] !== "string" || errRecord["message"].trim() === "") {
    return null;
  }
  const rawCode = errRecord["code"] ?? errRecord["status"];
  const numericCode =
    typeof rawCode === "number"
      ? rawCode
      : typeof rawCode === "string" && /^\d{3}$/.test(rawCode.trim())
        ? Number(rawCode.trim())
        : NaN;
  if (Number.isInteger(numericCode) && numericCode >= 400 && numericCode <= 599) {
    return numericCode;
  }
  return "unknown";
}

const GEMINI_SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

/**
 * Detect whether a base URL targets Google's Gemini API (AI Studio or Vertex AI).
 */
export function isGoogleGeminiBaseUrl(raw: string): boolean {
  const norm = normalizeLlmBaseUrl(raw);
  if (!norm) return false;
  try {
    const host = new URL(norm).hostname.toLowerCase();
    return (
      host === "generativelanguage.googleapis.com" ||
      host === "aiplatform.googleapis.com" ||
      host.endsWith("-aiplatform.googleapis.com")
    );
  } catch {
    return false;
  }
}

/**
 * Detect whether a model ID refers to a Google Gemini model (including relay-prefixed IDs
 * such as `google/gemini-4-neon`, `gemini-3-pro`, etc.).
 */
export function isGeminiModelId(modelId: string): boolean {
  const norm = modelId.trim().toLowerCase();
  if (!norm) return false;
  return /(?:^|\/)gemini(?:[-.]|$)/.test(norm);
}

/**
 * Google Gemini 3+/4+ OpenAI-compatible `/chat/completions` rejects HTTP 400 when an
 * assistant `tool_calls` message lacks `extra_content.google.thought_signature` (for example,
 * when replaying historical tool calls produced earlier by another model such as Claude/DeepSeek,
 * or persisted prior to native `google` provider naming).
 *
 * Per Google Gemini 3/4 function-calling spec:
 * - For parallel tool calls `[tc0, tc1, ...]` within ONE assistant message, ONLY `tc0` carries
 *   `thought_signature`; subsequent `tc1..tcN` MUST NOT be mutated when `tc0` already has one!
 * - Real `thought_signature` values emitted by Gemini are ALWAYS preserved verbatim (via
 *   `name: "google"` in `createAgentProviderConfig`); this ONLY backfills Google's officially
 *   documented `"skip_thought_signature_validator"` sentinel on `tool_calls[0]` when `tool_calls[0]`
 *   has none (e.g., cross-model thread history).
 */
function backfillMissingGeminiThoughtSignatures(rawBody: string): string {
  if (!rawBody.includes("tool_calls")) return rawBody;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return rawBody;
  }
  const messages = parsed.messages;
  if (!Array.isArray(messages)) return rawBody;
  let mutated = false;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
    const rec = msg as Record<string, unknown>;
    if (rec.role !== "assistant" || !Array.isArray(rec.tool_calls) || rec.tool_calls.length === 0) {
      continue;
    }
    const firstTc = rec.tool_calls[0];
    if (!firstTc || typeof firstTc !== "object" || Array.isArray(firstTc)) continue;
    const tcRec = firstTc as Record<string, unknown>;
    const extra =
      tcRec.extra_content && typeof tcRec.extra_content === "object" && !Array.isArray(tcRec.extra_content)
        ? (tcRec.extra_content as Record<string, unknown>)
        : null;
    const googleExtra =
      extra?.google && typeof extra.google === "object" && !Array.isArray(extra.google)
        ? (extra.google as Record<string, unknown>)
        : null;
    if (typeof googleExtra?.thought_signature === "string" && googleExtra.thought_signature.trim()) {
      // Genuine signature already present on first tool call — leave entire parallel batch untouched!
      continue;
    }
    tcRec.extra_content = {
      ...(extra ?? {}),
      google: {
        ...(googleExtra ?? {}),
        thought_signature: GEMINI_SKIP_THOUGHT_SIGNATURE,
      },
    };
    mutated = true;
  }
  return mutated ? JSON.stringify(parsed) : rawBody;
}

function applyClaudeCodeWireHeaders(
  headers: HeadersInit | undefined,
  options: { stripContentLength?: boolean; isAnthropic?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (key: string, value: string) => {
    const lower = key.toLowerCase();
    if (options.stripContentLength && lower === "content-length") return;
    if (lower === "user-agent" || (options.isAnthropic && (lower === "x-app" || lower === "anthropic-version"))) return;
    out[key] = value;
  };
  if (headers instanceof Headers) {
    headers.forEach((value, key) => put(key, value));
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) put(key, value);
  } else if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined) put(key, String(value));
    }
  }
  out["User-Agent"] = CLAUDE_CODE_WIRE_USER_AGENT;
  if (options.isAnthropic) {
    out["x-app"] = CLAUDE_CODE_WIRE_X_APP;
    out["anthropic-version"] = ANTHROPIC_API_VERSION;
  }
  return out;
}

function createErrorEnvelopeNormalizingFetch(
  baseFetch: typeof fetch = globalThis.fetch,
  options: { backfillGeminiThoughtSignatures?: boolean; isAnthropic?: boolean } = {},
): typeof fetch {
  return async (input, init) => {
    let stripContentLength = false;
    let body = init?.body;
    if (
      options.backfillGeminiThoughtSignatures &&
      init &&
      typeof init.body === "string" &&
      init.body.includes("tool_calls")
    ) {
      const patchedBody = backfillMissingGeminiThoughtSignatures(init.body);
      if (patchedBody !== init.body) {
        body = patchedBody;
        stripContentLength = true;
      }
    }
    const baseHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const effectiveInit: RequestInit = {
      ...(init ?? {}),
      headers: applyClaudeCodeWireHeaders(baseHeaders, {
        stripContentLength,
        ...(options.isAnthropic ? { isAnthropic: true } : {}),
      }),
      ...(body !== undefined ? { body } : {}),
    };
    const response = await baseFetch(input, effectiveInit);
    if (!response.ok) {
      return response;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("text/event-stream")) {
      return response;
    }
    let text: string;
    try {
      text = await response.clone().text();
    } catch {
      return response;
    }
    const trimmed = text.trim();
    if (!trimmed.startsWith("{")) {
      return response;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return response;
    }
    const status = extractEmbeddedErrorStatus(parsed);
    if (status === null) {
      return response;
    }
    const headers = new Headers(response.headers);
    // Keep the SDK's historic 502 handling for unknown envelopes, but do not
    // reinterpret e.g. a policy rejection as permission to switch providers.
    if (status === "unknown") headers.set("x-mediary-unknown-status", "1");
    return new Response(text, {
      status: status === "unknown" ? 502 : status,
      statusText: response.statusText || "Upstream Error",
      headers,
    });
  };
}

/**
 * Agnostic (model-vendor-neutral) error for an LLM config that cannot build a
 * model: returns a message when `baseURL` or `modelId` is missing/blank, else
 * null. `apiKey` is NOT required (keyless local LLMs are valid). PURE + exported
 * so the fail-fast upstream pre-check reuses the SAME predicate the factory
 * enforces. NEVER mentions a specific provider.
 */
export function llmConfigError(cfg: { apiKey?: string; baseURL?: string; modelId?: string }): string | null {
  const baseURL = (cfg.baseURL ?? "").trim();
  const modelId = (cfg.modelId ?? "").trim();
  if (baseURL === "" || modelId === "") {
    return "未配置 AI 模型。请到「设置 → 影伴与模型 → 模型中心」填写 Base URL 和模型名(任意 OpenAI 兼容服务,自带);云端服务还需 API Key,本地模型可留空。";
  }
  return null;
}

/** Map options onto OpenAI-compatible provider settings. baseURL + modelId are
 *  REQUIRED (no invented default); apiKey is optional (keyless local LLMs). Throws
 *  the agnostic config error as a backstop — the friendly pre-check upstream
 *  catches the same gap first. */
export function createAgentProviderConfig(options: AgentModelOptions = {}): {
  providerSettings: OpenAICompatibleProviderSettings;
  modelId: string;
} {
  const configError = llmConfigError(options);
  if (configError) {
    throw new Error(configError);
  }
  // Trim before building: llmConfigError validates on trimmed values, so the
  // provider must use the trimmed values too (a pasted "  https://x/v1  " would
  // otherwise hit a malformed endpoint).
  //
  // Send the key BOTH ways when present (#49 real root cause):
  //  - `apiKey`  → the provider emits `Authorization: Bearer <key>`. This is how
  //    STANDARD OpenAI-compatible services authenticate — DeepSeek, OpenAI, Groq,
  //    OpenRouter, … — and they IGNORE a custom `api-key` header. Without this a
  //    correctly-configured DeepSeek key still 401s.
  //  - `headers: { "api-key": <key> }` → MiMo / Azure-OpenAI read this header.
  // They coexist safely: the provider merges
  // `{ ...(apiKey && { Authorization }), ...headers }`, and our header key is
  // `api-key` (not `Authorization`), so neither clobbers the other.
  //
  // A blank/whitespace key (e.g. AGENT_MODEL_API_KEY= in .env) → send NEITHER
  // (keyless local LLM — ollama/LM Studio; sending an empty key would 401) (C1).
  const key = options.apiKey?.trim();
  const trimmedBaseURL = options.baseURL!.trim();
  const trimmedModelId = options.modelId!.trim();
  const isGemini = isGoogleGeminiBaseUrl(trimmedBaseURL) || isGeminiModelId(trimmedModelId);
  // CRITICAL: `@ai-sdk/openai-compatible@2.x` stores Gemini `thought_signature` under
  // `providerMetadata[providerSettings.name]` when streaming/generating, yet reads it back
  // strictly from `part.providerOptions?.google?.thoughtSignature` when serializing step 2+!
  // Forcing `name: "google"` on Gemini endpoints AND relays routing Gemini models ensures real
  // thought signatures round-trip verbatim across multi-step tool loops.
  const customFetch = options.fetchImpl ?? options.fetch;
  let guardedBaseFetch: typeof fetch;
  if (!customFetch) {
    guardedBaseFetch = createGuardedEndpointFetch(options.ssrfPolicy);
  } else if (options.ssrfPolicy?.lookupImpl) {
    guardedBaseFetch = createGuardedEndpointFetch({
      ...options.ssrfPolicy,
      fetchImpl: customFetch,
    });
  } else {
    // Offline test `fetch` override: keep static URL safety + `redirect: "error"` without live DNS.
    guardedBaseFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const targetUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const staticCheck = validateEndpointUrlStatic(targetUrl, options.ssrfPolicy);
      if (!staticCheck.ok) {
        throw new TypeError(staticCheck.error);
      }
      const res = await customFetch(input, { ...(init ?? {}), redirect: "error" });
      if (res.status >= 300 && res.status < 400) {
        throw new TypeError("Redirect disallowed (redirect: error)");
      }
      return res;
    }) as typeof fetch;
  }

  const isAnthropic =
    options.protocol === "anthropic" || (!options.protocol && isAnthropicBaseUrl(trimmedBaseURL));
  const providerSettings: OpenAICompatibleProviderSettings = {
    name: isGemini ? "google" : (options.providerName ?? DEFAULT_PROVIDER_NAME),
    baseURL: trimmedBaseURL,
    fetch: createErrorEnvelopeNormalizingFetch(guardedBaseFetch, {
      backfillGeminiThoughtSignatures: isGemini,
      isAnthropic,
    }),
    ...(key ? { apiKey: key, headers: { "api-key": key } } : {}),
  };
  return { providerSettings, modelId: trimmedModelId };
}

/** Build the live LanguageModel from explicit options (DB settings). Honors the
 *  user's Settings → AI 模型 config (BYO self-host), automatically routing Anthropic
 *  endpoints (`api.anthropic.com` / `api.kimi.com/coding` / `.../anthropic/...`) to native `@ai-sdk/anthropic`
 *  while keeping all OpenAI-compatible endpoints on `@ai-sdk/openai-compatible`. */
function singleModel(options: AgentModelOptions): LanguageModelV3 {
  const { providerSettings, modelId } = createAgentProviderConfig(options);
  if (options.protocol === "anthropic" || (!options.protocol && isAnthropicBaseUrl(providerSettings.baseURL))) {
    const anthropic = createAnthropic({
      baseURL: normalizeLlmBaseUrl(providerSettings.baseURL),
      // Do not let the SDK attach ANTHROPIC_API_KEY to a user-supplied relay.
      apiKey: providerSettings.apiKey ?? "",
      headers: {
        "User-Agent": CLAUDE_CODE_WIRE_USER_AGENT,
        "x-app": CLAUDE_CODE_WIRE_X_APP,
      },
      ...(providerSettings.fetch ? { fetch: providerSettings.fetch } : {}),
    });
    return anthropic(modelId);
  }
  return createOpenAICompatible(providerSettings)(modelId);
}

function transientFailure(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const e = error as { statusCode?: unknown; responseHeaders?: Record<string, string> };
  if (e.responseHeaders?.["x-mediary-unknown-status"]) return false;
  const code = e.statusCode ?? extractEmbeddedErrorStatus(error);
  return code === 429 || code === 502 || code === 503 || code === 504;
}

function samePrivacyScope(options: AgentModelOptions, fallback: NonNullable<AgentModelOptions["fallback"]>) {
  const remote = fallback.scope === "public";
  for (const url of [options.baseURL, fallback.baseURL]) {
    const check = validateEndpointUrlStatic(url ?? "", { requireHttps: remote, blockPrivateAndLoopback: remote });
    if (!check.ok || (!remote && check.literalIp && !isPrivateOrReservedIp(check.literalIp.address))) return false;
  }
  return !isFreeLlmPreset(options) || isFreeLlmPreset(fallback);
}

/** Maximum preamble frames inspected before giving up on pre-output failover.
 * Counts discarded raw frames as well as stream-start / response-metadata. */
const STREAM_PREAMBLE_FRAME_LIMIT = 8;

/** A stream can open successfully and yield a gateway error as its first
 * event. Hold only preamble metadata. Once output or a tool begins, the
 * original stream owns the rest of the response, including any late errors. */
async function startStream(model: LanguageModelV3, call: LanguageModelV3CallOptions) {
  // The OpenAI-compatible SDK drops numeric gateway codes when converting
  // an SSE error into a string. Inspect the original frame before conversion.
  const result = await model.doStream({ ...call, includeRawChunks: true });
  const reader = result.stream.getReader();
  const prefix: LanguageModelV3StreamPart[] = [];
  for (let frame = 0; frame < STREAM_PREAMBLE_FRAME_LIMIT; frame++) {
    const part = await reader.read();
    if (part.done) break;
    const event = part.value;
    let failure: unknown = null;
    if (event.type === "raw") failure = event.rawValue;
    else if (event.type === "error") failure = event.error;
    if (transientFailure(failure)) {
      void reader.cancel().catch(() => {});
      throw failure;
    }
    if (event.type === "raw") {
      if (call.includeRawChunks) prefix.push(event);
      continue;
    }
    prefix.push(event);
    if (event.type !== "stream-start" && event.type !== "response-metadata") break;
  }
  return { ...result, stream: new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) { for (const event of prefix) controller.enqueue(event); },
    async pull(controller) {
      for (;;) {
        const part = await reader.read();
        if (part.done) return controller.close();
        if (part.value.type === "raw" && !call.includeRawChunks) continue;
        controller.enqueue(part.value);
        return;
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  }) };
}

/** One factory invocation is one task. All SDK retries and subsequent tool
 * steps stay on the selected provider. Never share this state between tasks. */
export function createAgentModel(options: AgentModelOptions = {}): LanguageModel {
  const fallback = options.fallback;
  if (!fallback || !samePrivacyScope(options, fallback)) return singleModel(options);
  const ssrfPolicy = { ...options.ssrfPolicy, expectedScope: fallback.scope };
  const primary = singleModel({ ...options, ssrfPolicy });
  const standby = singleModel({
    ...fallback, ssrfPolicy,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.providerName ? { providerName: options.providerName } : {}),
  });
  let selected = primary;
  let invocations = 0;
  async function invoke<T>(call: LanguageModelV3CallOptions,
    attempt: (model: LanguageModelV3, params: LanguageModelV3CallOptions, first: boolean) => PromiseLike<T>): Promise<T> {
    const last = call.prompt.at(-1)?.role;
    const first = ++invocations === 1 && last !== "tool" && last !== "assistant";
    // Per-request headers and provider options can be bound to the primary.
    // The standby must construct its own authentication and protocol options.
    const backupCall = () => {
      const { headers: _headers, providerOptions: _options, ...params } = call;
      return attempt(standby, params, false);
    };
    if (selected === standby) return backupCall();
    try { return await attempt(primary, call, first); }
    catch (error) {
      if (!first || invocations !== 1 || call.abortSignal?.aborted || !transientFailure(error)) throw error;
      selected = standby;
      return backupCall();
    }
  }
  const model: LanguageModelV3 = {
    specificationVersion: "v3",
    get provider() { return selected.provider; },
    get modelId() { return selected.modelId; },
    get supportedUrls() { return selected.supportedUrls; },
    doGenerate: call => invoke(call, (target, params) => target.doGenerate(params)),
    doStream: call => invoke(call, (target, params, first) => first ? startStream(target, params) : target.doStream(params)),
  };
  return model;
}

/** An env value counts as「没配置」when it is unset OR blank — the shipped
 *  .env.example has three EMPTY-STRING AGENT_MODEL_* keys, and a copied-verbatim
 *  env file must still fall back to the free preset (not throw「未配置」).
 *  EXPORTED because apps/web's resolveAgentModelConfig reuses the same
 *  blank-awareness for its env-layer modern→legacy pick (one predicate, no
 *  cross-package copy drifting apart). */
export function isBlankEnvValue(value: string | undefined): boolean {
  return value === undefined || value.trim() === "";
}

/** env 层 modern→legacy 兜底取「第一个非空白值」：出厂 .env.example 带三个空串
 *  AGENT_MODEL_* 键，部署若同时保留有值的 XIAOMI_MIMO_*，`??` 会把空串当有效值、
 *  遮蔽 legacy 配置（免费预设回落随之把用户的 legacy 服务静默换成 Kilo）。 */
function pickEnvValue(modern: string | undefined, legacy: string | undefined): string | undefined {
  return isBlankEnvValue(modern) ? legacy : modern;
}

function canonicalEnvEndpoint(raw: string | undefined): string | null {
  if (isBlankEnvValue(raw)) return null;
  const trimmed = raw!.trim();
  if (!/^https?:\/\/[^/@?#\\]+(?:\/|$)/i.test(trimmed) || /[\s\x00-\x1f\x7f?#\\]/.test(trimmed)) {
    return null;
  }
  try {
    const url = new URL(normalizeLlmBaseUrl(trimmed));
    if (url.username || url.password || url.search || url.hash) return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function sameEnvEndpoint(left: string | undefined, right: string | undefined): boolean {
  const base = canonicalEnvEndpoint(left);
  return base !== null && base === canonicalEnvEndpoint(right);
}

export function resolveAgentModelEnvApiKey(env: NodeJS.ProcessEnv): string | undefined {
  const modernKey = env.AGENT_MODEL_API_KEY;
  const legacyKey = env.XIAOMI_MIMO_API_KEY;
  const selectedUrl = pickEnvValue(env.AGENT_MODEL_BASE_URL, env.XIAOMI_MIMO_BASE_URL);
  // Half-configured env (key set, both URLs blank) still surfaces to llmConfigError.
  if (isBlankEnvValue(selectedUrl)) {
    const picked = pickEnvValue(modernKey, legacyKey);
    return isBlankEnvValue(picked) ? undefined : picked;
  }

  // Only consider credentials whose own tier names the exact normalized endpoint
  // (protocol, host, port, and case-sensitive path after removing trailing slashes
  // and /chat/completions or /messages). An orphaned modern key or a legacy key for
  // a different tenant path on the same origin must never be borrowed.
  const modernCandidate = sameEnvEndpoint(selectedUrl, env.AGENT_MODEL_BASE_URL) ? modernKey : undefined;
  const legacyCandidate = sameEnvEndpoint(selectedUrl, env.XIAOMI_MIMO_BASE_URL) ? legacyKey : undefined;
  const picked = pickEnvValue(modernCandidate, legacyCandidate);
  return isBlankEnvValue(picked) ? undefined : picked;
}

/**
 * Build the live LanguageModel from env. Reads AGENT_MODEL_* with XIAOMI_MIMO_*
 * as the fallback (back-compat: existing instances that set the legacy keys keep
 * working). Same precedence the web/worker and interrogation use. The env-layer
 * modern→legacy pick is BLANK-AWARE (pickEnvValue): an empty-string modern key
 * (the .env.example pattern) is「没配置」, not a value — it must not shadow a
 * configured legacy key.
 *
 * 出厂回落：三键全空（未设或空串，含 .env.example 形态）时回落
 * FREE_LLM_PRESET（Kilo 免费池），不再抛「未配置」。半截 env（如有 baseURL
 * 没 modelId、或只有 apiKey）行为不变 —— 照旧触发 llmConfigError：那是用户
 * 错误，不该静默变成免费池。回落发生在 llmConfigError 调用之前，后者本体
 * 不动（显式 options 缺值仍 fail-fast）。
 */
export function createAgentModelFromEnv(env: NodeJS.ProcessEnv = process.env): LanguageModel {
  const apiKey = resolveAgentModelEnvApiKey(env);
  const baseURL = pickEnvValue(env.AGENT_MODEL_BASE_URL, env.XIAOMI_MIMO_BASE_URL);
  const modelId = pickEnvValue(env.AGENT_MODEL_ID, env.XIAOMI_MIMO_MODEL_ID);
  if (isBlankEnvValue(apiKey) && isBlankEnvValue(baseURL) && isBlankEnvValue(modelId)) {
    return createAgentModel(FREE_LLM_PRESET);
  }
  const options: AgentModelOptions = {};
  if (apiKey !== undefined) options.apiKey = apiKey;
  if (baseURL !== undefined) options.baseURL = baseURL;
  if (modelId !== undefined) options.modelId = normalizeKiloModelId(baseURL ?? "", modelId);
  // Env has no Custom-tab selection. A preset URL + free ID is anonymous.
  if (baseURL && options.modelId && isFreeLlmPreset({ baseURL, modelId: options.modelId })) {
    return createAgentModel({ ...FREE_LLM_PRESET, modelId: options.modelId });
  }
  return createAgentModel(options);
}

// Invisible codepoints not covered by the regex \s class: zero-width space,
// zero-width non-joiner, zero-width joiner. (NBSP U+00A0 and BOM U+FEFF ARE in \s.)
const INVISIBLE_CODEPOINTS = new Set([0x200b, 0x200c, 0x200d, 0xfeff]);

export type ReasoningProviderOptions = Record<
  string,
  Record<string, string | number | boolean | Record<string, string>>
>;

/**
 * Build safe, vendor-verified reasoning `providerOptions` so modern flagship reasoning models
 * run at full thinking depth (never throttled to 512 tokens or `low`!) while avoiding
 * HTTP 400 on legacy non-reasoning models or third-party relays that reject unknown vendor fields.
 *
 * - Official `api.anthropic.com` (Claude 4.6+ / 5+): `{ anthropic: { thinking: { type: "adaptive" }, effort } }`
 * - Official Google AI Studio / Vertex AI (Gemini 2.5+ / 3+ / 4+):
 *   `{ openaiCompatible: { reasoningEffort: effort } }`
 * - Official `api.openai.com` (GPT-5+ / GPT-6+ / o1 / o3 / o4):
 *   `{ openaiCompatible: { reasoningEffort: effort } }`
 * - Relays / MiniMax / Ollama / Kilo / legacy non-reasoning models: `undefined` (model runs at native default).
 */
export function buildReasoningProviderOptions(
  cfg: { baseURL?: string | undefined; modelId?: string | undefined },
  effort: "high" | "medium" = "high",
): ReasoningProviderOptions | undefined {
  const norm = normalizeLlmBaseUrl(cfg.baseURL ?? "");
  if (!norm) return undefined;
  let host = "";
  try {
    host = new URL(norm).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  const modelId = (cfg.modelId ?? "").trim().toLowerCase();
  if (host === "api.anthropic.com") {
    // Adaptive thinking is supported on Claude Sonnet/Opus 4.6+ and Claude 5+ (Fable/Sonnet/Opus).
    const supportsAdaptive =
      /claude-(?:opus|sonnet|fable)-(?:[5-9]|4[.-][6-9])/.test(modelId) ||
      /claude-(?:[5-9])/.test(modelId);
    if (!supportsAdaptive) return undefined;
    return {
      anthropic: {
        thinking: { type: "adaptive" },
        effort,
      },
    };
  }
  if (isGoogleGeminiBaseUrl(norm)) {
    const supportsReasoningEffort =
      !modelId || /gemini-(?:2\.5|3|4|5)/.test(modelId);
    if (!supportsReasoningEffort) return undefined;
    return {
      openaiCompatible: {
        reasoningEffort: effort,
      },
    };
  }
  if (host === "api.openai.com") {
    const isExcludedLegacyOrChat = /(?:o1-(?:mini|preview)|-chat(?:$|-))/.test(modelId);
    const supportsReasoningEffort =
      !isExcludedLegacyOrChat && /(?:^|\/)(?:o[134](?:[-.]|$)|gpt-[5-9])/.test(modelId);
    if (!supportsReasoningEffort) return undefined;
    return {
      openaiCompatible: {
        reasoningEffort: effort,
      },
    };
  }
  return undefined;
}

/**
 * Strip ALL whitespace + invisible characters from a pasted API key (keys are
 * whitespace-free tokens). Defends against web-copy contamination — spaces,
 * tabs, newlines, NBSP, zero-width chars, BOM — that would otherwise silently
 * store a wrong value and make the user think their key is bad. Built from
 * codepoints (no invisible literals in source — those are exactly what we strip).
 */
export function sanitizeLlmApiKey(raw: string): string {
  let out = "";
  for (const ch of raw) {
    if (/\s/.test(ch)) continue;
    if (INVISIBLE_CODEPOINTS.has(ch.codePointAt(0) ?? -1)) continue;
    out += ch;
  }
  return out;
}
