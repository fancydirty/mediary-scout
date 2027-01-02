// Generic connectivity/transport failures (DNS, TLS, socket, timeout, fetch).
const TRANSIENT_PATTERNS = [
  "econnreset",
  "etimedout",
  "econnrefused",
  "enotfound",
  "eai_again",
  "epipe",
  "socket disconnected",
  "socket hang up",
  "fetch failed",
  "network socket",
  "cannot connect to api",
  "secure tls connection",
  "timeout",
  "network error",
];

// Shared by the user-facing LLM guidance and the HTTP backoff classifier.
export const RATE_LIMIT_TEXT_PATTERNS = [
  "too many requests",
  "rate limit",
  "rate_limit",
  "quota exceeded",
  "resource_exhausted",
  "requests per minute",
  "速率限制",
  "请求频率",
  "频率超限",
  "并发数超限",
  "访问过于频繁",
] as const;

// Hard billing / account-balance exhaustion phrases. Shared by transient-error
// (must fail fast without wasting auto-requeue retries) and agent-error (402 guidance).
export const HARD_QUOTA_TEXT_PATTERNS = [
  "payment required",
  "insufficient_quota",
  "insufficient quota",
  "exceeded your current quota",
  "exceeded_current_quota",
  "insufficient balance",
  "insufficient_balance",
  "insufficient credits",
  "account balance is insufficient",
  "credit balance is too low",
  "billing hard limit",
  "余额不足",
  "账户已欠费",
  "账号已欠费",
  "套餐已到期",
  "预扣费额度失败",
  "用户额度不足",
  "令牌额度不足",
  "令牌额度已用尽",
  "账户额度不足",
] as const;

export const SERVER_ERROR_TEXT_PATTERNS = [
  "internal server error",
  "bad gateway",
  "service unavailable",
  "gateway timeout",
] as const;

const HTTP_STATUS_TEXT_PATTERNS = [...RATE_LIMIT_TEXT_PATTERNS, ...SERVER_ERROR_TEXT_PATTERNS];
// Require HTTP context rather than mistaking a resource ID or episode number for a status.
const HTTP_STATUS_TEXT = /\b(?:http(?:\/\d(?:\.\d)?)?(?: status(?: code)?)?|status(?: code)?|origin error|gateway returned)\s*[:=]?\s*([45]\d{2})\b/;
const LEADING_STATUS_TEXT = /^([45]\d{2})(?:$|\s|:)/;

export function normalizedErrorText(error: unknown, includeName = true): string {
  if (typeof error === "string") return error.toLowerCase();
  if (!error || typeof error !== "object") return "";
  const { name, message } = error as { name?: unknown; message?: unknown };
  const prefix = includeName && typeof name === "string" ? `${name} ` : "";
  return (prefix + (typeof message === "string" ? message : "")).toLowerCase();
}

/**
 * 提取错误节点上携带的 HTTP 状态码：AI SDK 的 APICallError 放在数值字段
 * `statusCode` 上，部分 fetch 封装用同义字段 `responseStatus` —— 两个都认，
 * `statusCode` 优先。只认 number（字符串形态的 "503" 由文本模式覆盖）。
 * 无则 null。
 *
 * 共享给两处按状态码分类的判定器 —— 本文件的退避闸门和 agent-error.ts 的
 * 免费档 headline 桶 —— 保证口径不漂移（Copilot r3 C：`{responseStatus:503}`
 * 退避重试耗尽后，headline 分类器因只读 statusCode 把它读成 generic 网络标题
 * 而不是 Kilo 指引）。
 */
export function extractHttpStatus(error: unknown): number | null {
  if (error === null || typeof error !== "object") {
    return null;
  }
  const { statusCode, responseStatus } = error as { statusCode?: unknown; responseStatus?: unknown };
  if (typeof statusCode === "number") {
    return statusCode;
  }
  if (typeof responseStatus === "number") {
    return responseStatus;
  }
  return null;
}

/** Prefer the SDK's structured status; some wrappers only preserve HTTP status text. */
export function reportedHttpStatus(error: unknown): number | null {
  const structured = extractHttpStatus(error);
  if (structured !== null) return structured;
  const normalized = normalizedErrorText(error, false).trim();
  const code = (HTTP_STATUS_TEXT.exec(normalized) ?? LEADING_STATUS_TEXT.exec(normalized))?.[1];
  return code === undefined ? null : Number(code);
}

function isRetryableHttpEvidence(status: number | null, message: string): boolean {
  if (HARD_QUOTA_TEXT_PATTERNS.some((pattern) => message.includes(pattern))) return false;
  return status === null
    ? HTTP_STATUS_TEXT_PATTERNS.some((pattern) => message.includes(pattern))
    : status === 429 || (status >= 500 && status <= 599 && status !== 501);
}

/** Recognize retryable HTTP evidence at one node, including message-only SDK/gateway failures. */
export function nodeCarriesHttpStatusShape(error: unknown): boolean {
  return isRetryableHttpEvidence(reportedHttpStatus(error), normalizedErrorText(error));
}

/** Enable 429/5xx backoff only after the caller confirms an LLM error. */
export interface TransientClassificationOptions {
  httpStatusClassified?: boolean;
}

export function isTransientAcquisitionError(
  error: unknown,
  depth = 0,
  opts?: TransientClassificationOptions,
): boolean {
  let http = false;
  let explicitHttp = false;
  let transport = false;
  for (let node = error; node != null && depth <= 5; depth++, node = (node as { cause?: unknown }).cause) {
    const status = reportedHttpStatus(node);
    // A definitive auth/billing/model/config failure wins over incidental timeout or 429 wording.
    if (status === 401 || status === 402 || status === 403 || status === 404 || status === 501) return false;
    const message = normalizedErrorText(node);
    if (HARD_QUOTA_TEXT_PATTERNS.some((pattern) => message.includes(pattern))) return false;
    if (isRetryableHttpEvidence(status, message)) {
      http = true;
      explicitHttp ||= status !== null || message.includes("gateway timeout") || message.includes("bad gateway") ||
        RATE_LIMIT_TEXT_PATTERNS.some((pattern) => message.includes(pattern));
    }
    transport ||= TRANSIENT_PATTERNS.some((pattern) => message.includes(pattern));
  }
  const llmHttp = http && opts?.httpStatusClassified === true;
  // A reported drive/search HTTP failure beats a generic fetch wrapper, but
  // incidental copy like "service unavailable" must not hide a socket failure.
  return llmHttp || (!explicitHttp && transport);
}
