import type { TransferAttempt } from "../domain.js";

/**
 * Systemic transfer-block detection. A magnet must be materialized via 115 云下载/
 * 离线下载 (or a quark 转存) — if that is blocked at the ACCOUNT level (quota
 * exhausted, login expired, not-VIP) then EVERY candidate fails for the same
 * reason, even though the resources exist. Reporting that as "no_coverage / 暂未
 * 找到资源" blames the resource for an account problem (别甩锅). This classifier
 * distinguishes "account is blocked" from "these particular links are dead", so the
 * report can say "转存失败:配额不足" (actionable: top up / re-login) instead.
 *
 * Returns the block reason when nothing landed and at least one failure carries
 * a drive or account error. Dead-link messages
 * (过期/取消/错误的链接/不存在) are NOT systemic — they don't trigger a block.
 */
const SYSTEMIC_PATTERNS: RegExp[] = [
  /配额|额度|quota/i,
  /VIP|会员|升级/i,
  // Native offline resource failures are candidate-local. Only an explicit
  // cleanup failure is systemic because continuing could allow a late task to
  // land alongside another candidate.
  /(?:PAN123|PIKPAK)_OFFLINE_CLEANUP_FAILED|PIKPAK_SUBMISSION_UNCONFIRMED/,
  /PIKPAK_API_FAILED: HTTP (?:429|403 insufficient_scope|503 service_unavailable)/,
  /(?:云下载|离线下载).*(?:配额|额度|VIP|会员)|(?:配额|额度|VIP|会员).*(?:云下载|离线下载)/i,
  /登录|重新登陆|未登录|登陆超时|登录超时/,
  /PAN115_AUTH|AUTH_FAILED|未授权|鉴权/i,
];

// OAuth descriptions are provider-controlled. Words like 登录, 配额 and even
// 分享不存在 in a transient response say nothing about the account or the link.
export function isGuangYaRefreshTransient(message: string): boolean {
  return /\bGUANGYA_REFRESH_TRANSIENT\b/.test(message);
}

const TOKEN_PERSIST_FAILURE = /\b(GUANGYA|PIKPAK)_TRANSIENT:\s*token persistence failed\b/;
const GUANGYA_WRITER_MISSING = /\bGUANGYA_REFRESH_FAILED:\s*no durable credential writer\b/;
const GUANGYA_REFRESH_REVOKED = /\bGUANGYA_REFRESH_FAILED:\s*(?:invalid_grant|invalid_token|expired_token|401)\b/;
const GUANGYA_REFRESH_OTHER = /\bGUANGYA_REFRESH_FAILED(?::\s*[a-zA-Z0-9_-]+)?/;
const GUANGYA_AUTH_REJECTION = /\bGUANGYA_AUTH_FAILED\b/;

/** A failure of one destination is conclusive at settlement only if no drive
 * landed anything. Some failures also block the forced reread after failover. */
export function classifyDriveBlock(message: string): { reason: string; blocksRead: boolean } | null {
  if (isGuangYaRefreshTransient(message)) return null;
  const persist = TOKEN_PERSIST_FAILURE.exec(message);
  if (persist) {
    const drive = persist[1] === "PIKPAK" ? "PikPak" : "光鸭云盘";
    return { reason: `${drive}无法保存更新后的授权，请检查主机的凭据写入权限后重试。`, blocksRead: true };
  }
  if (GUANGYA_WRITER_MISSING.test(message)) {
    return { reason: "光鸭云盘无法保存更新后的授权，请检查主机的凭据写入权限后重试。", blocksRead: true };
  }
  if (GUANGYA_REFRESH_REVOKED.test(message) || GUANGYA_AUTH_REJECTION.test(message)) {
    return { reason: "光鸭云盘授权已失效，请重新登录后重试。", blocksRead: true };
  }
  if (GUANGYA_REFRESH_OTHER.test(message)) {
    return { reason: "光鸭云盘刷新授权失败，请稍后重试。", blocksRead: false };
  }
  const largeList = /listItems returned (\d+) items, above maxListItemsPerResponse=(\d+)/.exec(message);
  if (largeList || message.includes("PAN115_LIST_TOO_LARGE")) {
    const count = largeList?.[1] ?? /\bcount=(\d+)/.exec(message)?.[1];
    const limit = largeList?.[2] ?? /\blimit=(\d+)/.exec(message)?.[1];
    const detail = count && limit ? `有 ${count} 个条目，超过读取上限 ${limit} 条` : "条目数超过读取上限";
    return { reason: `115 网盘目录${detail}。请拆分目录或调高 MEDIA_TRACK_115_MAX_LIST_ITEMS。`, blocksRead: true };
  }
  const pageLimit = /\b(PAN115|QUARK|UC)_LIST_PAGE_LIMIT\b/.exec(message);
  if (pageLimit) {
    const drive = pageLimit[1] === "PAN115" ? "115 网盘" : pageLimit[1] === "QUARK" ? "夸克网盘" : "UC网盘";
    const pages = /exceeded (\d+) pages/.exec(message)?.[1];
    return { reason: `${drive}目录超过分页读取上限${pages ? `（${pages} 页）` : ""}，请拆分目录后重试。`, blocksRead: true };
  }
  if (message.includes("PAN115_RATE_LIMIT")) {
    const reason = message.includes("budget exhausted")
      ? "115 网盘本轮接口调用已达上限，请稍后重试。"
      : "115 网盘触发限流，请稍后重试或换用其他网盘。";
    // A transfer-only refusal leaves a reserve for inspection and cleanup.
    return { reason, blocksRead: !message.includes("transfer budget exhausted") };
  }
  if (message.includes("SANDBOX_DRIVE_OUT_OF_SPACE")) {
    const label = /SANDBOX_DRIVE_OUT_OF_SPACE:\s*(.+?) (?:空间已满|剩余空间)/.exec(message)?.[1];
    return { reason: `${label || "网盘"}空间不足，请清理空间或换用其他网盘。`, blocksRead: false };
  }
  // A per-file limit ("单文件容量超过上限") does not mean the drive is full.
  if (/容量不足|容量已满|空间不足|空间已满/.test(message)) return { reason: message.trim(), blocksRead: false };
  if (/PAN115_(?:DIRECTORY_NOT_FOUND|LIST_ITEMS_FAILED)/.test(message)) {
    return { reason: "115 网盘目录读取失败，请检查目录是否存在并重试。", blocksRead: true };
  }
  if (message.includes("PAN115_CREATE_FOLDER_FAILED")) {
    return { reason: "115 网盘创建目录失败，请检查目录权限后重试。", blocksRead: false };
  }
  return null;
}

/**
 * Per-message predicate: is this providerMessage a SYSTEMIC account-level block
 * (quota / auth / VIP) rather than an ordinary dead link? The agent stops grinding
 * on a systemic block (every candidate will fail); it iterates to the next on a
 * dead link. Reused by the sandbox (transferCandidate / transferUntilLanded).
 */
export function isSystemicTransferBlockMessage(message: string | null | undefined, hasMultipleDrives = false): boolean {
  const normalized = (message ?? "").trim();
  if (isGuangYaRefreshTransient(normalized)) return false;
  if (classifyDriveBlock(normalized)) return !hasMultipleDrives;
  return normalized.length > 0 && SYSTEMIC_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** Record only recognized storage errors. Sandbox input refusals and arbitrary
 * exceptions must not turn into persistent provider failures. */
export function recordStorageFailure(
  attempts: TransferAttempt[],
  workflowRunId: string,
  candidateId: string,
  phase: "prepare" | "execute",
  error: unknown,
): void {
  const providerMessage = error instanceof Error ? error.message : String(error);
  if (providerMessage.startsWith("SANDBOX_") && !providerMessage.startsWith("SANDBOX_DRIVE_OUT_OF_SPACE")) return;
  if (!isSystemicTransferBlockMessage(providerMessage)) return;
  attempts.push({
    id: `${workflowRunId}_${phase}_error_${attempts.length + 1}`,
    workflowRunId, candidateId, status: "failed",
    // Keep the refusal code, never the OAuth server's free-form description.
    providerMessage:
      TOKEN_PERSIST_FAILURE.exec(providerMessage)?.[0] ??
      GUANGYA_WRITER_MISSING.exec(providerMessage)?.[0] ??
      GUANGYA_REFRESH_REVOKED.exec(providerMessage)?.[0] ??
      GUANGYA_REFRESH_OTHER.exec(providerMessage)?.[0] ??
      GUANGYA_AUTH_REJECTION.exec(providerMessage)?.[0] ??
      providerMessage,
    materializedFileIds: [],
  });
}

export function classifyTransferBlock(
  attempts: TransferAttempt[],
): { reason: string; driveBlocked?: true } | null {
  if (attempts.length === 0) {
    return null;
  }
  // Something landed → not a systemic block (the account can transfer).
  if (attempts.some((a) => a.status === "succeeded" || a.materializedFileIds.length > 0)) {
    return null;
  }
  const reasons = new Set<string>();
  const fallbacks = new Set<string>();
  for (const attempt of attempts) {
    // Only a genuine FAILED transfer signals a block — a no_target_change (115 has
    // no cached copy / nothing new) can carry an incidental message that must NOT
    // be misread as an account-level block.
    if (attempt.status !== "failed" || isGuangYaRefreshTransient(attempt.providerMessage)) {
      continue;
    }
    const drive = classifyDriveBlock(attempt.providerMessage);
    if (drive) reasons.add(drive.reason);
    else if (SYSTEMIC_PATTERNS.some(pattern => pattern.test(attempt.providerMessage))) {
      const trimmed = attempt.providerMessage.trim();
      if (trimmed) fallbacks.add(trimmed);
    }
  }
  if (reasons.size) {
    return { reason: [...reasons, ...fallbacks].join(" "), driveBlocked: true };
  }
  return fallbacks.size ? { reason: [...fallbacks].join(" ") } : null;
}
