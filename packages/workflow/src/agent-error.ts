import {
  extractHttpStatus,
  HARD_QUOTA_TEXT_PATTERNS,
  nodeCarriesHttpStatusShape,
  normalizedErrorText,
  RATE_LIMIT_TEXT_PATTERNS as LLM_RATE_LIMIT_PATTERNS,
  reportedHttpStatus,
  SERVER_ERROR_TEXT_PATTERNS,
} from "./acquisition-v2/transient-error.js";

/**
 * The model's own content moderation cut the reply before anything was transferred.
 *
 * 《出入平安》(2026-09-24): a porn title in the candidate list made MiMo stop the reply
 * right after viewResourceSnapshot. The content-filter recovery turn (#267) only
 * finishes what already landed — it has no search/transfer tools by design — so with
 * nothing transferred it could only reportNoCoverage, and the user read 「暂未找到可用
 * 资源」 while a 2160p candidate sat in the document. Nothing was searched-and-missed:
 * the model refused to continue. So the run fails LOUD with this, naming the model as
 * the cause. Deliberately NOT a transient error (no "timeout"/"network" words): the
 * same model re-reading the same candidates will be cut again, so auto-retry would only
 * burn attempts.
 */
export class AgentContentFilterError extends Error {
  constructor() {
    super(
      "AI 模型的内容审查中断了回答(content-filter),本次还没有转存任何资源 —— 这不是没有资源。可以稍后重试；主机用户可到 设置 → 影伴与模型 → 模型中心 换一个审查较宽松的模型渠道，成员请联系影院主机。",
    );
    this.name = "AgentContentFilterError";
  }
}

/** The actionable, model-agnostic message shown when the agent's LLM call fails auth. */
export const LLM_AUTH_GUIDANCE =
  "AI 模型鉴权失败（401）：主机用户请到「设置 → 影伴与模型 → 模型中心」检查密钥是否有效、模型是否有权限；成员请联系影院主机。";

/**
 * Shown when the agent's LLM calls exhaust the AI SDK's retries on 429.
 *
 * issue #229 的真实现场:用户看到「Failed after 3 attempts. Last error: Too Many
 * Requests」,而且**多个网盘任务同时报同一句** —— 因为 429 不是网盘返回的,是它们
 * 共同上游(agent 调用的 LLM)返回的。AI SDK 把 429 当可重试错误(默认 maxRetries:
 * 2 → 共 3 次尝试),全失败后抛 RetryError,那句英文就是它的 message。
 *
 * 原样透传的代价:用户以为网盘坏了或本程序坏了(他因此提了 issue),而真正该做的是
 * 换一个额度充足的模型渠道或稍后重试。所以这条指引必须明确「与网盘和本程序无关」。
 */
export const LLM_RATE_LIMIT_GUIDANCE =
  "AI 模型请求被限流（429），不是网盘故障。请稍后重试或降低同时处理数；若反复出现，主机用户请到 设置 → 影伴与模型 → 模型中心 检查模型渠道的额度，成员请联系影院主机。";

export const LLM_QUOTA_GUIDANCE =
  "AI 模型服务余额或配额不足（402），不是网盘空间或会员故障。主机用户请到「设置 → 影伴与模型 → 模型中心」为当前模型渠道充值、检查令牌额度或切换其他模型；成员请联系影院主机。";

// LLM-SPECIFIC auth markers (case-insensitive). Deliberately NOT the bare numeric
// "401"/"403" substrings — those over-match netdisk (brand) auth errors whose
// messages carry the status number (e.g. "GUANGYA_AUTH_FAILED: 401 after refresh")
// and would be misreported as an AI-模型 problem (Copilot #51 C3). These words are
// what an OpenAI-compatible endpoint actually returns on a key/permission failure.
const LLM_AUTH_PATTERNS = [
  "unauthorized",
  "forbidden",
  "invalid api key",
  "invalid_api_key",
  "incorrect api key",
  "authentication",
];

// Netdisk (storage brand) auth errors are a TOKEN problem with the user's drive,
// not the AI model. They are thrown as Pan115AuthError / QuarkAuthError /
// GuangYaAuthError / TianyiAuthError / Pan123AuthError with these message prefixes
// (and class names). If any of these markers is present anywhere in the error (or
// its cause chain), it is NEVER an LLM-auth error — even if it carries a 401/403
// statusCode or the word in its text.
// Netdisk-side markers that must SHORT-CIRCUIT the LLM rate-limit mapping.
//
// 两类:
//  1. 中文限流提示(115「请求过于频繁」/夸克「访问频繁」)——网盘侧限流;
//  2. **转存/网盘动作前缀**——探针实测:网盘网关也会返回英文「Too Many Requests」
//     (例如 "转存失败: Too Many Requests"),只匹配英文 429 文案会把它误判成
//     「换 LLM 渠道」,把用户引向完全错误的方向(与 BRAND_AUTH_MARKERS 同款教训)。
const BRAND_RATE_LIMIT_MARKERS = [
  // Do not use bare「频繁」: LLMs also report「访问过于频繁」without a drive marker.
  "请求过于频繁",
  "访问频繁",
  "访问过快",
  "操作过于频繁",
  "网盘",
  "转存",
  "transfer_failed",
  "transfer failed",
  "分享",
  "share link",
];

const BRAND_AUTH_MARKERS = [
  "guangya",
  "pikpak",
  "quark",
  // NOT a bare "uc": that is a substring of "no such model" ("no s-uc-h"), which
  // would misclassify an LLM 404 as a netdisk auth failure — caught by the full
  // suite 2026-10-23. The "uc_" ERROR-CODE PREFIX is the right granularity: it
  // covers every UC_* code (UC_AUTH_FAILED, UC_LIST_ITEMS_FAILED,
  // UC_CREATE_FOLDER_FAILED, UC_SHARE_TOKEN_FAILED, UC_MOVE_FAILED, …) so a UC
  // 429/5xx short-circuits as a brand error instead of looking like an LLM one,
  // while "no such model" (no underscore) still falls through to the LLM paths.
  "uc_",
  "pan115",
  "tianyi",
  "pan123",
  "pikpak",
  "pan115autherror",
  "quarkautherror",
  "clouddriveautherror",
  "guangyaautherror",
  "tianyiautherror",
  "pan123autherror",
  "pikpakautherror",
];

export function hasNonLlmUpstreamCause(error: unknown): boolean {
  let node = error;
  for (let depth = 0; node != null && depth <= 5; depth++) {
    if (isNonLlmUpstreamError(node)) return true;
    node = (node as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * True if `error` (or anything in its `cause` chain — the AI SDK wraps the real
 * error) is an LLM authentication failure: an AI-SDK APICallError with a 401/403
 * statusCode, OR a message matching an LLM-specific auth marker. A netdisk (brand)
 * auth error short-circuits to false — even with a 401 statusCode — so a drive
 * token problem is never mislabeled an AI-模型 problem. Recursion-bounded.
 */
export function isLlmAuthError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 5) {
    return false;
  }
  // A brand auth error anywhere short-circuits: NOT an LLM-auth error.
  if (hasNonLlmUpstreamCause(error)) {
    return false;
  }
  const status = extractHttpStatus(error);
  if (status === 401 || status === 403) {
    return true;
  }
  const msg = normalizedErrorText(error);
  if (LLM_AUTH_PATTERNS.some((pattern) => msg.includes(pattern))) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? false : isLlmAuthError(cause, depth + 1);
}

/**
 * True if `error` (or anything in its `cause` chain — the AI SDK wraps the real
 * error) is an LLM rate-limit failure: a structured or explicitly reported 429,
 * or a throttling phrase (including the AI SDK's own "Failed after N attempts. Last
 * error: Too Many Requests"). A netdisk (brand) error short-circuits to false —
 * even with a 429 statusCode — so a drive throttle is never mislabeled an
 * AI-模型 problem. Recursion-bounded.
 */
export function isLlmRateLimitError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 5) {
    return false;
  }
  // Check upstream markers even when the wrapper carries its own status code.
  if (hasNonLlmUpstreamCause(error)) {
    return false;
  }
  if (reportedHttpStatus(error) === 429) {
    return true;
  }
  const msg = normalizedErrorText(error);
  if (LLM_RATE_LIMIT_PATTERNS.some((pattern) => msg.includes(pattern))) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? false : isLlmRateLimitError(cause, depth + 1);
}

// 搜索源（非 LLM 的 HTTP 上游）：connector/Prowlarr 的报错前缀。免费档失败文案要
// 点名 Kilo，把搜索源的 4xx/5xx 说成「Kilo 池不可用」会把用户引向完全错误的
// 方向 —— 与 BRAND_*_MARKERS 同款短路教训。
const NON_LLM_UPSTREAM_MARKERS = [
  ...BRAND_AUTH_MARKERS, ...BRAND_RATE_LIMIT_MARKERS,
  "云下载", "离线下载", "离线配额", "空间不足", "容量不足", "容量已满",
  "syncpaymentrequirederror", "synchttperror",
  "prowlarr", "pansou", "local_subtitle_", "drive_file_not_found",
  "resource_source_fault:", "connector_", "discoveryendpointerror",
  "source_bad_response", "source_request_error", "sourceprotocolerror", "sourcerequesterror", "tmdbhttperror",
];

/**
 * True if `error` (or anything in its `cause` chain) is an LLM hard quota /
 * billing exhaustion failure (HTTP 402, `insufficient_quota`, `Insufficient Balance`,
 * `Insufficient credits`, NewAPI/OneAPI token quota exhausted, etc.).
 * Short-circuits to false when any chain node carries a netdisk/search/Sync marker.
 */
export function isLlmQuotaError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 5) {
    return false;
  }
  if (hasNonLlmUpstreamCause(error)) {
    return false;
  }
  if (reportedHttpStatus(error) === 402) {
    return true;
  }
  const msg = normalizedErrorText(error);
  if (HARD_QUOTA_TEXT_PATTERNS.some((pattern) => msg.includes(pattern))) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? false : isLlmQuotaError(cause, depth + 1);
}

/** Brand and source markers short-circuit LLM classification on any cause-chain node. */
function isNonLlmUpstreamError(error: unknown): boolean {
  // A worker boundary can serialize a drive/source error into an ordinary object.
  const details = error as { code?: unknown; errorCode?: unknown } | null;
  const msg = [normalizedErrorText(error), details?.code, details?.errorCode]
    .filter((value): value is string => typeof value === "string").join(" ").toLowerCase();
  return NON_LLM_UPSTREAM_MARKERS.some((marker) => msg.includes(marker));
}

// Model-retired markers (case-insensitive). A gateway that dropped the model
// says one of these. Deliberately NOT a bare "404" substring and NOT a bare
// statusCode-404 match: dead netdisk share links 404 constantly (a dead-link
// error carries statusCode 404), and misreading those as「模型下架」would point
// the user at 设置 → AI 模型 for a dead-link problem. Only the unambiguous
// model-gone phrasing counts.
const MODEL_GONE_PATTERNS = [
  "model not found",
  "model_not_found",
  "no such model",
  "model does not exist",
];

/**
 * True if `error` (or anything in its `cause` chain) is an LLM「模型下架」failure —
 * the free pool swapped its lineup and the configured model id no longer resolves.
 * Used ONLY to pick the free-tier「内置免费模型已失效」failure copy; a non-LLM
 * upstream short-circuits to false. Recursion-bounded.
 */
export function isLlmModelGoneError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 5) {
    return false;
  }
  if (hasNonLlmUpstreamCause(error)) {
    return false;
  }
  const msg = normalizedErrorText(error);
  if (MODEL_GONE_PATTERNS.some((pattern) => msg.includes(pattern))) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? false : isLlmModelGoneError(cause, depth + 1);
}

/**
 * True if `error` (or anything in its `cause` chain) is an LLM gateway server
 * fluctuation: a 5xx statusCode, or a standard 5xx phrase in the message. Used
 * ONLY to pick the free-tier「Kilo 公共免费池暂时不可用」failure copy; a non-LLM
 * upstream (netdisk / connector / Prowlarr) short-circuits to false. Recursion-bounded.
 */
export function isLlmServerError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 5) {
    return false;
  }
  if (hasNonLlmUpstreamCause(error)) {
    return false;
  }
  const status = reportedHttpStatus(error);
  if (status !== null && status >= 500 && status <= 599) {
    return true;
  }
  const msg = normalizedErrorText(error);
  if (SERVER_ERROR_TEXT_PATTERNS.some((pattern) => msg.includes(pattern))) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? false : isLlmServerError(cause, depth + 1);
}

/**
 * True if `error` (or anything in its `cause` chain) carries the HTTP-status
 * SHAPE the gated transient layer actually matches — including the message-only
 * forms SDK/gateway wrappers may return without a numeric field.
 * The shape check delegates to transient-error's nodeCarriesHttpStatusShape
 * (single source of truth), so the gate can never be narrower than the gated
 * capability again (Copilot r6 M).
 *
 * A non-LLM upstream (netdisk brand / connector / Prowlarr) short-circuits to
 * false on any chain node — a drive's or search source's 5xx never enables
 * LLM backoff just because it carries a status token.
 * Recursion-bounded.
 */
export function isLlmHttpStatusError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 5) {
    return false;
  }
  if (hasNonLlmUpstreamCause(error)) {
    return false;
  }
  if (nodeCarriesHttpStatusShape(error)) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? false : isLlmHttpStatusError(cause, depth + 1);
}

/**
 * Map a captured agent-run error to a USER-FACING message. LLM auth/401 and
 * rate-limit/429 failures become actionable, provider-agnostic guidance; every
 * other error keeps its original message. Does NOT touch the original error —
 * logs keep the raw detail.
 */
export function describeAgentRunError(error: unknown): string {
  if (isLlmQuotaError(error)) {
    return LLM_QUOTA_GUIDANCE;
  }
  if (isLlmAuthError(error)) {
    return LLM_AUTH_GUIDANCE;
  }
  if (isLlmRateLimitError(error)) {
    return LLM_RATE_LIMIT_GUIDANCE;
  }
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return "Workflow failed";
}

/** Max length of the error summary appended to a retry notification. Long enough
 *  to carry a provider message ("夸克登录超时"/"分享已取消"/"访问频繁"…), short
 *  enough for a push/card line. */
const NOTIFY_SUMMARY_MAX = 140;

/**
 * A SHORT, SECRET-SAFE one-line summary of an error message, for surfacing the
 * real cause in a *retry* notification (previously hidden behind "网络波动").
 *
 * Notifications are user-visible (in-app card + Bark/Server酱/企微 push), and a
 * raw drive error can carry a cookie/token/query-credential. This collapses
 * whitespace, redacts obvious secret material, then truncates — so the user sees
 * WHY it is retrying without us leaking their credentials into a push channel.
 *
 * Order matters: redact BEFORE truncating (never truncate a secret in half and
 * leak the prefix). The raw error is untouched — logs + auditEvents keep full
 * detail for our own diagnosis.
 */
export function summarizeErrorForNotification(raw: string): string {
  let s = raw.replace(/\s+/g, " ").trim();
  // URL userinfo credentials: scheme://user:pass@host → scheme://***@host
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1***@");
  // key/token/cookie/password style assignments: name=<value> → name=***
  // (covers cookie=, token=, api_key=, access_token=, pwd=, stoken=, __puus=, sid=…)
  s = s.replace(
    // The name prefix is optional: a bare `token=…` / `cookie=…` must redact too.
    /((?:[A-Za-z_][A-Za-z0-9_-]*)?(?:key|token|cookie|secret|pass(?:word|wd)?|sign|stoken|puus|sid))\s*[=:]\s*[^\s,;&"']{6,}/gi,
    "$1=***",
  );
  // Bare long opaque secrets (>=32 chars of base64url/hex-ish, no spaces) → ***
  s = s.replace(/[A-Za-z0-9_-]{32,}/g, "***");
  if (s.length > NOTIFY_SUMMARY_MAX) {
    s = `${s.slice(0, NOTIFY_SUMMARY_MAX - 1)}…`;
  }
  return s;
}
