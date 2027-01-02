import { describe, expect, it } from "vitest";
import {
  extractHttpStatus,
  HARD_QUOTA_TEXT_PATTERNS,
  isTransientAcquisitionError,
  RATE_LIMIT_TEXT_PATTERNS,
} from "../src/acquisition-v2/transient-error.js";

// Workers enable HTTP backoff only for LLM (not drive/search) failures.
const httpOn = { httpStatusClassified: true } as const;

describe("isTransientAcquisitionError", () => {
  it("matches connection-class errors", () => {
    for (const msg of [
      "Cannot connect to API: Client network socket disconnected before secure TLS connection was established",
      "fetch failed",
      "read ECONNRESET",
      "connect ETIMEDOUT 1.2.3.4:443",
      "connect ECONNREFUSED",
      "getaddrinfo ENOTFOUND webapi.115.com",
      "getaddrinfo EAI_AGAIN api.example.com",
      "socket hang up",
    ]) {
      expect(isTransientAcquisitionError(new Error(msg)), msg).toBe(true);
    }
  });

  it("matches AI SDK RetryError wrapping a connection error", () => {
    const err = new Error(
      "Failed after 3 attempts. Last error: Cannot connect to API: Client network socket disconnected",
    );
    err.name = "AI_RetryError";
    expect(isTransientAcquisitionError(err)).toBe(true);
  });

  it("recurses into error.cause", () => {
    const inner = new Error("read ECONNRESET");
    const outer = new Error("acquisition step failed");
    (outer as Error & { cause?: unknown }).cause = inner;
    expect(isTransientAcquisitionError(outer)).toBe(true);
  });

  it("is false for non-transient failures", () => {
    expect(isTransientAcquisitionError(new Error("no coverage found"))).toBe(false);
    expect(isTransientAcquisitionError(new Error("validation failed: bad title"))).toBe(false);
    expect(isTransientAcquisitionError(new Error("agent gave up after max steps"))).toBe(false);
    expect(isTransientAcquisitionError("a plain string")).toBe(false);
    expect(isTransientAcquisitionError(undefined)).toBe(false);
  });

  it("matches HTTP throttle / server-fluctuation errors (429 / 5xx) when the flag is on", () => {
    for (const msg of [
      "Request failed with status code 429",
      "Failed after 3 attempts. Last error: Too Many Requests",
      "rate limit exceeded, retry after 60s",
      "Service Unavailable (HTTP 503)",
      "503 Bad Gateway from upstream",
      "Request failed with status code 500",
      "502 Bad Gateway from upstream",
      "504 Gateway Timeout",
    ]) {
      expect(isTransientAcquisitionError(new Error(msg), 0, httpOn), msg).toBe(true);
    }
  });

  it.each([
    "您的账户已达到速率限制，请您控制请求频率",
    "速率限制", "请求频率", "频率超限", "并发数超限", "访问过于频繁",
  ])("detects a message-only throttle %s only with HTTP backoff enabled", (message) => {
    const error = new Error(`Failed after 3 attempts. Last error: ${message}`);
    expect(isTransientAcquisitionError(error, 0, httpOn)).toBe(true);
    expect(isTransientAcquisitionError(error)).toBe(false);
  });

  it("detects a 429 wrapped in the error cause chain (AI SDK wrapping) when the flag is on", () => {
    const inner = new Error("Too Many Requests");
    const outer = new Error("Failed after 3 attempts");
    (outer as { cause?: unknown }).cause = inner;
    expect(isTransientAcquisitionError(outer, 0, httpOn)).toBe(true);
  });

  // Copilot r2 D：AI SDK 的 APICallError 把 HTTP 状态码放在数值字段 statusCode
  // 上，message 可能完全不含数字（如 "Request failed"）—— 只扫文本会漏退避。
  it("matches a numeric statusCode even when the message has no code (AI SDK APICallError shape)", () => {
    expect(isTransientAcquisitionError({ statusCode: 503, message: "Request failed" }, 0, httpOn)).toBe(true);
    const err = new Error("Request failed");
    (err as Error & { statusCode?: number }).statusCode = 503;
    expect(isTransientAcquisitionError(err, 0, httpOn)).toBe(true);
    const responseStatusOnly = new Error("Request failed");
    (responseStatusOnly as Error & { responseStatus?: number }).responseStatus = 429;
    expect(isTransientAcquisitionError(responseStatusOnly, 0, httpOn)).toBe(true);
  });

  it("is FALSE for a numeric statusCode that is not transient (404 model retired)", () => {
    expect(isTransientAcquisitionError({ statusCode: 404, message: "Request failed" }, 0, httpOn)).toBe(false);
    const err = new Error("Request failed");
    (err as Error & { statusCode?: number }).statusCode = 404;
    expect(isTransientAcquisitionError(err, 0, httpOn)).toBe(false);
  });

  it("checks the numeric statusCode at every cause-chain node", () => {
    const inner = new Error("Request failed");
    (inner as Error & { statusCode?: number }).statusCode = 429;
    const outer = new Error("AI_CallError: request aborted");
    (outer as { cause?: unknown }).cause = inner;
    expect(isTransientAcquisitionError(outer, 0, httpOn)).toBe(true);
  });

  // 404 / model-not-found 绝不是瞬时错：模型下架（免费池换模型）重试也不会好，
  // 必须终止失败走 fail-loud 文案（worker 侧另有「内置免费模型已失效」指引）。
  it("is FALSE for 404 / model-not-found (model retired is not transient)", () => {
    for (const msg of [
      "Model not found: nvidia/nemotron-3-ultra-550b-a55b:free",
      "Request failed with status code 404",
      "no such model on this gateway",
    ]) {
      expect(isTransientAcquisitionError(new Error(msg)), msg).toBe(false);
    }
  });

  // ---- Copilot r3 A：501（Not Implemented）是服务端配置/实现问题，永久错误 ——
  //
  // 数值分支原来写成 500≤code<600，把 501 也吞进去 —— 同一个 501，带在
  // statusCode 上进退避队列、写在 message 里却终止，同错不同形不同命。现在
  // 数值与文本两侧都排除 501。
  it("is FALSE for a numeric statusCode 501 (Not Implemented is permanent, never requeued)", () => {
    expect(isTransientAcquisitionError({ statusCode: 501, message: "Not Implemented" }, 0, httpOn)).toBe(false);
    const err = new Error("Request failed");
    (err as Error & { statusCode?: number }).statusCode = 501;
    expect(isTransientAcquisitionError(err, 0, httpOn)).toBe(false);
  });

  it("still requeues numeric statusCode 503 (regression: the 501 carve-out must not swallow the 5xx band)", () => {
    expect(isTransientAcquisitionError({ statusCode: 503, message: "Request failed" }, 0, httpOn)).toBe(true);
    const responseStatusOnly = new Error("Request failed");
    (responseStatusOnly as Error & { responseStatus?: number }).responseStatus = 503;
    expect(isTransientAcquisitionError(responseStatusOnly, 0, httpOn)).toBe(true);
  });

  // ---- Copilot r3 B：message-only 5xx 全段（Cloudflare 520/522/524 带）——
  //
  // 文本匹配原来只枚举 "500"/"502"/"503"/"504" 子串，message 含 "HTTP 520"
  // （Cloudflare 网关常见 520/522/524）不匹配 → 不退避。现在改为词边界正则
  // 提取独立三位 5xx token，同样排除 501。
  it("matches message-only HTTP 5xx, including the Cloudflare 52x band", () => {
    for (const msg of [
      "HTTP 520 from gateway",
      "HTTP 522 Connection timed out (Cloudflare)",
      "Origin error 524",
    ]) {
      expect(isTransientAcquisitionError(new Error(msg), 0, httpOn), msg).toBe(true);
    }
  });

  it("is FALSE for a message whose only 5xx token is 501 (message side mirrors the numeric carve-out)", () => {
    expect(isTransientAcquisitionError(new Error("HTTP 501"), 0, httpOn)).toBe(false);
  });

  it("is FALSE for longer numbers that merely contain 5xx digits (word boundaries)", () => {
    expect(isTransientAcquisitionError(new Error("fileId 50345 not found"), 0, httpOn)).toBe(false);
    expect(isTransientAcquisitionError(new Error("任务 5030 号处理失败"), 0, httpOn)).toBe(false);
  });

  it("requires HTTP context for numbers that can be resource identifiers", () => {
    expect(isTransientAcquisitionError(new Error("任务 503 处理失败"), 0, httpOn)).toBe(false);
    expect(isTransientAcquisitionError(new Error("PAN115_LIST_FAILED: fetch failed for folder 503"))).toBe(true);
  });

  it.each(["status code 401", "HTTP 402", "402 Payment Required", "HTTP/1.1 403", "HTTP 404", "501 Not Implemented"])(
    "fails fast for message-only %s despite incidental transport wording", (status) => {
      const error = new Error("fetch failed", { cause: new Error(status) });
      expect(isTransientAcquisitionError(error, 0, httpOn)).toBe(false);
    },
  );

  it("fails fast on HTTP 402 and hard billing/quota exhaustion phrases even when wrapped in 429 (#355)", () => {
    expect(RATE_LIMIT_TEXT_PATTERNS).not.toContain("insufficient_quota");
    expect(RATE_LIMIT_TEXT_PATTERNS).toContain("quota exceeded");
    expect(RATE_LIMIT_TEXT_PATTERNS).toContain("resource_exhausted");
    expect(HARD_QUOTA_TEXT_PATTERNS).toContain("insufficient_quota");

    // Gemini 429 RPM quota exceeded remains transient when HTTP classification is on
    expect(isTransientAcquisitionError(new Error("RESOURCE_EXHAUSTED: Quota exceeded"), 0, httpOn)).toBe(true);

    expect(isTransientAcquisitionError({ statusCode: 402, message: "Request failed" }, 0, httpOn)).toBe(false);
    expect(isTransientAcquisitionError({ responseStatus: 402, message: "Payment Required" }, 0, httpOn)).toBe(false);

    for (const phrase of [
      "You exceeded your current quota, please check your plan and billing details.",
      "insufficient_quota",
      "Insufficient Balance",
      "Insufficient credits",
      "credit balance is too low",
      "令牌额度已用尽",
      "预扣费额度失败",
      "账户已欠费",
      "套餐已到期",
    ]) {
      const wrapped429 = Object.assign(new Error(phrase), { statusCode: 429 });
      expect(isTransientAcquisitionError(wrapped429, 0, httpOn), phrase).toBe(false);
      expect(isTransientAcquisitionError(new Error(phrase), 0, httpOn), phrase).toBe(false);
    }
  });

  it("WITHOUT the flag, HTTP status shapes are NOT transient, even with transport wording", () => {
    for (const [label, error] of [
      ["429 text", new Error("Request failed with status code 429")] as const,
      ["rate-limit phrase", new Error("Too Many Requests")] as const,
      ["5xx text", new Error("Service Unavailable (HTTP 503)")] as const,
      ["Cloudflare 5xx text", new Error("HTTP 520 from gateway")] as const,
      ["wrapped HTTP timeout", new Error("fetch failed", { cause: new Error("HTTP 504 Gateway Timeout") })] as const,
      ["gateway timeout phrase", new Error("CONNECTOR_HTTP_ERROR: Gateway Timeout")] as const,
      ["numeric statusCode", { statusCode: 503, message: "Request failed" }] as const,
      ["numeric 429 on an Error", Object.assign(new Error("Request failed"), { statusCode: 429 })] as const,
      ["numeric status in cause chain", (() => {
        const inner = Object.assign(new Error("Request failed"), { statusCode: 429 });
        const outer = new Error("AI_CallError: request aborted");
        (outer as { cause?: unknown }).cause = inner;
        return outer;
      })()] as const,
    ]) {
      expect(isTransientAcquisitionError(error), label).toBe(false);
    }
  });

  it("keeps transport retries when the wrapper has only generic service-failure wording", () => {
    const error = new Error("PAN115_REQUEST_FAILED: service unavailable", { cause: new Error("connect ETIMEDOUT") });
    expect(isTransientAcquisitionError(error)).toBe(true);
  });

  it("connection-class errors stay transient with or without HTTP backoff", () => {
    expect(isTransientAcquisitionError(new Error("fetch failed"))).toBe(true);
    expect(isTransientAcquisitionError(new Error("read ECONNRESET"), 0, httpOn)).toBe(true);
    expect(isTransientAcquisitionError(new Error("Cannot connect to API: socket disconnected"), 0, httpOn)).toBe(true);
  });

  // ---- Copilot r3 C：状态提取 helper 的契约（transient 与 agent-error 共用）----
  it("extractHttpStatus reads statusCode and responseStatus (statusCode wins), null otherwise", () => {
    expect(extractHttpStatus({ statusCode: 503 })).toBe(503);
    expect(extractHttpStatus({ responseStatus: 429 })).toBe(429);
    expect(extractHttpStatus({ statusCode: 503, responseStatus: 500 })).toBe(503);
    expect(extractHttpStatus(new Error("no status fields"))).toBeNull();
    expect(extractHttpStatus("HTTP 500")).toBeNull();
    expect(extractHttpStatus(null)).toBeNull();
    expect(extractHttpStatus(undefined)).toBeNull();
  });
});
