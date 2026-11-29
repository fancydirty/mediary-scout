/**
 * Durable WeChat QR login session store persisted per account in repository settings
 * (`channel:wx_qr_sessions`) via atomic compare-and-set. Survives rolling deploys,
 * multi-worker routing, and process restarts while strictly scoped by `accountId` (5-min TTL).
 *
 * State machine (all cross-worker transitions enforced via repository CAS):
 *   `pending` --(claimAndPersistWeixinBinding / claimWeixinQrSessionForBinding)--> `binding` (60s recoverable lease)
 *   `binding` --(releaseWeixinQrSessionClaim)------------------------------------> `pending` (recoverable on startup error)
 *   `binding` --(completeWeixinQrSession)----------------------------------------> `completed` (retained 5m as completion proof)
 */

import { randomBytes } from "node:crypto";
import type { WorkflowRepository } from "@media-track/workflow";
import { getWorkflowRepository } from "../workflow-runtime";

export type WeixinQrSessionState = "pending" | "binding" | "completed";

export interface WeixinQrLoginSession {
  sessionId: string;
  accountId: string;
  qrcode: string;
  currentBaseUrl: string;
  createdAt: number;
  expiresAt: number;
  state?: WeixinQrSessionState;
  claimToken?: string;
  claimExpiresAt?: number;
  completedAt?: number;
  completedOwnerUserIdMask?: string;
}

export type ClaimWeixinQrSessionResult =
  | { status: "claimed"; claimToken: string }
  | { status: "already_completed"; ownerUserIdMask?: string | undefined }
  | { status: "in_progress" }
  | { status: "expired" };

export type DeleteWeixinQrSessionResult = {
  deleted: boolean;
  state: WeixinQrSessionState | "missing";
  ownerUserIdMask?: string | undefined;
};

const SESSION_TTL_MS = 5 * 60 * 1000;
const CLAIM_LEASE_MS = 60 * 1000;
const MAX_SESSIONS_PER_ACCOUNT = 8;
export const WX_QR_SESSIONS_KEY = "channel:wx_qr_sessions";

function parseSessionsDict(raw: string | null): Record<string, WeixinQrLoginSession> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, WeixinQrLoginSession>;
  } catch {
    return {};
  }
}

function isLiveBinding(s: WeixinQrLoginSession | undefined, now: number): boolean {
  return Boolean(
    s && s.state === "binding" && typeof s.claimExpiresAt === "number" && s.claimExpiresAt > now,
  );
}

function isSessionRetained(s: WeixinQrLoginSession | undefined, now: number): boolean {
  if (!s) return false;
  if (s.state === "completed") {
    const completedAt = typeof s.completedAt === "number" ? s.completedAt : s.createdAt;
    return completedAt + SESSION_TTL_MS > now;
  }
  if (isLiveBinding(s, now)) {
    return true;
  }
  return typeof s.expiresAt === "number" && s.expiresAt > now;
}

/**
 * Prune expired entries while NEVER evicting any live `binding` lease under the capacity cap.
 */
function pruneDict(
  dict: Record<string, WeixinQrLoginSession>,
  now: number,
): Record<string, WeixinQrLoginSession> {
  const retained = Object.entries(dict).filter(([, s]) => isSessionRetained(s, now));
  const liveBindings = retained.filter(([, s]) => isLiveBinding(s, now));
  const evictable = retained
    .filter(([, s]) => !isLiveBinding(s, now))
    .sort(([, a], [, b]) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt))
    .slice(0, Math.max(0, MAX_SESSIONS_PER_ACCOUNT - liveBindings.length));
  return Object.fromEntries([...liveBindings, ...evictable]);
}

async function mutateSessionsCas<R>(
  repo: WorkflowRepository,
  accountId: string,
  fn: (dict: Record<string, WeixinQrLoginSession>) => {
    next: Record<string, WeixinQrLoginSession>;
    result: R;
    changed: boolean;
  },
): Promise<R> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const raw = await repo.getAccountSetting(accountId, WX_QR_SESSIONS_KEY);
    const current = parseSessionsDict(raw);
    const { next, result, changed } = fn(current);
    if (!changed) return result;
    const serialized = JSON.stringify(next);
    if (serialized === raw) return result;
    const won = await repo.compareAndSetAccountSetting(accountId, WX_QR_SESSIONS_KEY, raw, serialized);
    if (won) return result;
  }
  throw new Error("微信扫码会话并发更新冲突，请重试");
}

export async function createWeixinQrSession(params: {
  accountId: string;
  qrcode: string;
  baseUrl: string;
  repo?: WorkflowRepository | undefined;
}): Promise<WeixinQrLoginSession> {
  const repo = params.repo ?? getWorkflowRepository();
  const now = Date.now();
  const sessionId = `wxqr_${randomBytes(12).toString("hex")}`;
  const session: WeixinQrLoginSession = {
    sessionId,
    accountId: params.accountId,
    qrcode: params.qrcode,
    currentBaseUrl: params.baseUrl,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
    state: "pending",
  };
  return mutateSessionsCas(repo, params.accountId, (dict) => {
    const pruned = pruneDict(dict, now);
    const liveCount = Object.values(pruned).filter((s) => isLiveBinding(s, now)).length;
    if (liveCount >= MAX_SESSIONS_PER_ACCOUNT) {
      throw new Error("当前正在进行的微信绑定请求过多，请稍后重试");
    }
    pruned[sessionId] = session;
    return { next: pruneDict(pruned, now), result: session, changed: true };
  });
}

export async function getWeixinQrSessionForAccount(
  sessionId: string,
  accountId: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<WeixinQrLoginSession | null> {
  const now = Date.now();
  const raw = await repo.getAccountSetting(accountId, WX_QR_SESSIONS_KEY);
  const dict = parseSessionsDict(raw);
  const s = dict[sessionId];
  if (!s || s.accountId !== accountId || !isSessionRetained(s, now)) {
    return null;
  }
  return s;
}

export async function updateWeixinQrSessionBaseUrl(
  sessionId: string,
  accountId: string,
  nextBaseUrl: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<void> {
  const now = Date.now();
  await mutateSessionsCas(repo, accountId, (dict) => {
    const pruned = pruneDict(dict, now);
    const hit = pruned[sessionId];
    if (!hit || hit.accountId !== accountId || (hit.state && hit.state !== "pending")) {
      return { next: pruned, result: undefined, changed: false };
    }
    pruned[sessionId] = { ...hit, currentBaseUrl: nextBaseUrl };
    return { next: pruned, result: undefined, changed: true };
  });
}

/**
 * Evaluate and transition a session record in-memory for claiming.
 * Always checks `completed` and live `binding` lease BEFORE original QR `expiresAt`
 * so a late concurrent poll can NEVER delete an active binding lease!
 */
function evaluateClaimTransition(
  dict: Record<string, WeixinQrLoginSession>,
  sessionId: string,
  accountId: string,
  claimToken: string,
  now: number,
): {
  next: Record<string, WeixinQrLoginSession>;
  result: ClaimWeixinQrSessionResult;
  changed: boolean;
} {
  const pruned = pruneDict(dict, now);
  const hit = pruned[sessionId];
  if (!hit || hit.accountId !== accountId) {
    return {
      next: pruned,
      result: { status: "expired" },
      changed: Object.keys(pruned).length !== Object.keys(dict).length,
    };
  }
  if (hit.state === "completed") {
    return {
      next: pruned,
      result: { status: "already_completed", ownerUserIdMask: hit.completedOwnerUserIdMask },
      changed: false,
    };
  }
  if (isLiveBinding(hit, now)) {
    return { next: pruned, result: { status: "in_progress" }, changed: false };
  }
  if (hit.expiresAt <= now) {
    delete pruned[sessionId];
    return { next: pruned, result: { status: "expired" }, changed: true };
  }
  pruned[sessionId] = {
    ...hit,
    state: "binding",
    claimToken,
    claimExpiresAt: now + CLAIM_LEASE_MS,
  };
  return {
    next: pruned,
    result: { status: "claimed", claimToken },
    changed: true,
  };
}

/**
 * Cross-worker atomic CAS claim for binding a confirmed QR session.
 */
export async function claimWeixinQrSessionForBinding(
  sessionId: string,
  accountId: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<ClaimWeixinQrSessionResult> {
  const now = Date.now();
  const claimToken = randomBytes(12).toString("hex");
  return mutateSessionsCas<ClaimWeixinQrSessionResult>(repo, accountId, (dict) =>
    evaluateClaimTransition(dict, sessionId, accountId, claimToken, now),
  );
}

/**
 * Atomically claim the QR session (`pending` -> `binding`) AND write all WeChat credential/cursor
 * settings inside ONE conditional repository transaction (`compareAndSetAccountSettingsBatch`),
 * guarded on the observed `WX_QR_SESSIONS_KEY` value. Guarantees that a stale or racing worker
 * can NEVER write credentials after losing session ownership.
 */
export async function claimAndPersistWeixinBinding(params: {
  sessionId: string;
  accountId: string;
  repo: WorkflowRepository;
  buildBindEntries: () => Promise<ReadonlyArray<{ key: string; value: string }>>;
}): Promise<ClaimWeixinQrSessionResult> {
  const { sessionId, accountId, repo, buildBindEntries } = params;
  if (!repo.compareAndSetAccountSettingsBatch) {
    throw new Error("当前存储不支持原子保存微信通道配置，请升级存储后端");
  }
  const claimToken = randomBytes(12).toString("hex");
  for (let attempt = 0; attempt < 6; attempt++) {
    const now = Date.now();
    const raw = await repo.getAccountSetting(accountId, WX_QR_SESSIONS_KEY);
    const current = parseSessionsDict(raw);
    const { next, result } = evaluateClaimTransition(current, sessionId, accountId, claimToken, now);
    if (result.status !== "claimed") {
      return result;
    }
    const bindEntries = await buildBindEntries();
    const allEntries: Array<{ key: string; value: string }> = [
      ...bindEntries,
      { key: WX_QR_SESSIONS_KEY, value: JSON.stringify(next) },
    ];
    const won = await repo.compareAndSetAccountSettingsBatch(accountId, WX_QR_SESSIONS_KEY, raw, allEntries);
    if (won) {
      return result;
    }
  }
  throw new Error("微信扫码绑定并发冲突，请稍后重试");
}

/**
 * Release an active `binding` claim back to `pending` ONLY if still owned by `claimToken`,
 * so a transient startup/reconciliation failure remains cleanly retryable.
 */
export async function releaseWeixinQrSessionClaim(
  sessionId: string,
  accountId: string,
  claimToken: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<boolean> {
  const now = Date.now();
  return mutateSessionsCas<boolean>(repo, accountId, (dict) => {
    const pruned = pruneDict(dict, now);
    const hit = pruned[sessionId];
    if (
      !hit ||
      hit.accountId !== accountId ||
      hit.state !== "binding" ||
      hit.claimToken !== claimToken
    ) {
      return { next: pruned, result: false, changed: false };
    }
    const { claimToken: _dropToken, claimExpiresAt: _dropExp, ...rest } = hit;
    pruned[sessionId] = { ...rest, state: "pending" };
    return { next: pruned, result: true, changed: true };
  });
}

/**
 * Permanently finalize a claimed QR session as `completed` ONLY if still owned by `claimToken`.
 * Throws on repository/CAS failure rather than silently leaving a confirmed session reusable.
 */
export async function completeWeixinQrSession(
  sessionId: string,
  accountId: string,
  claimToken: string,
  ownerUserIdMask: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<boolean> {
  const now = Date.now();
  return mutateSessionsCas<boolean>(repo, accountId, (dict) => {
    const pruned = pruneDict(dict, now);
    const hit = pruned[sessionId];
    if (
      !hit ||
      hit.accountId !== accountId ||
      hit.state !== "binding" ||
      hit.claimToken !== claimToken
    ) {
      return { next: pruned, result: false, changed: false };
    }
    const { claimToken: _dropToken, claimExpiresAt: _dropExp, ...rest } = hit;
    pruned[sessionId] = {
      ...rest,
      state: "completed",
      completedAt: now,
      completedOwnerUserIdMask: ownerUserIdMask,
    };
    return { next: pruned, result: true, changed: true };
  });
}

/**
 * Delete a QR session ONLY when it is still `pending` (or legacy stateless), so a stale concurrent
 * poll returning `expired`/`binded_redirect` can NEVER erase a live `binding` or `completed` record.
 */
export async function deleteWeixinQrSession(
  sessionId: string,
  accountId: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<DeleteWeixinQrSessionResult> {
  const now = Date.now();
  return mutateSessionsCas<DeleteWeixinQrSessionResult>(repo, accountId, (dict) => {
    const pruned = pruneDict(dict, now);
    const hit = pruned[sessionId];
    if (!hit || hit.accountId !== accountId) {
      return {
        next: pruned,
        result: { deleted: false, state: "missing" },
        changed: Object.keys(pruned).length !== Object.keys(dict).length,
      };
    }
    if (hit.state === "completed") {
      return {
        next: pruned,
        result: {
          deleted: false,
          state: "completed",
          ownerUserIdMask: hit.completedOwnerUserIdMask,
        },
        changed: false,
      };
    }
    if (isLiveBinding(hit, now)) {
      return {
        next: pruned,
        result: { deleted: false, state: "binding" },
        changed: false,
      };
    }
    delete pruned[sessionId];
    return {
      next: pruned,
      result: { deleted: true, state: "pending" },
      changed: true,
    };
  });
}
