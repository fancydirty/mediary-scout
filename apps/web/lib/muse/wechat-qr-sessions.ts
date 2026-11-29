/**
 * Durable WeChat QR login session store persisted per account in repository settings
 * (`channel:wx_qr_sessions`) via atomic compare-and-set. Survives rolling deploys,
 * multi-worker routing, and process restarts while strictly scoped by `accountId` (5-min TTL).
 *
 * State machine (all cross-worker transitions enforced via repository CAS):
 *   `pending` --(claimWeixinQrSessionForBinding)--> `binding` (60s recoverable lease)
 *   `binding` --(releaseWeixinQrSessionClaim)-----> `pending` (recoverable on bind/startup error)
 *   `binding` --(completeWeixinQrSession)---------> `completed` (retained 5m as completion proof)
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

const SESSION_TTL_MS = 5 * 60 * 1000;
const CLAIM_LEASE_MS = 60 * 1000;
const MAX_SESSIONS_PER_ACCOUNT = 8;
const WX_QR_SESSIONS_KEY = "channel:wx_qr_sessions";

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

function isSessionRetained(s: WeixinQrLoginSession | undefined, now: number): boolean {
  if (!s) return false;
  if (s.state === "completed") {
    const completedAt = typeof s.completedAt === "number" ? s.completedAt : s.createdAt;
    return completedAt + SESSION_TTL_MS > now;
  }
  if (s.state === "binding" && typeof s.claimExpiresAt === "number" && s.claimExpiresAt > now) {
    return true;
  }
  return typeof s.expiresAt === "number" && s.expiresAt > now;
}

function pruneDict(
  dict: Record<string, WeixinQrLoginSession>,
  now: number,
): Record<string, WeixinQrLoginSession> {
  const valid = Object.entries(dict)
    .filter(([, s]) => isSessionRetained(s, now))
    .sort(([, a], [, b]) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt))
    .slice(0, MAX_SESSIONS_PER_ACCOUNT);
  return Object.fromEntries(valid);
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
 * Cross-worker atomic CAS claim for binding a confirmed QR session.
 * - Missing or expired session -> `{ status: "expired" }` (NEVER falsely treated as completed).
 * - Already completed session -> `{ status: "already_completed", ownerUserIdMask }` (explicit proof).
 * - Active lease held by another worker -> `{ status: "in_progress" }`.
 * - Pending or expired lease -> acquires a fresh recoverable `claimToken` (`state: "binding"`).
 */
export async function claimWeixinQrSessionForBinding(
  sessionId: string,
  accountId: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<ClaimWeixinQrSessionResult> {
  const now = Date.now();
  const claimToken = randomBytes(12).toString("hex");
  return mutateSessionsCas<ClaimWeixinQrSessionResult>(repo, accountId, (dict) => {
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
    if (hit.expiresAt <= now) {
      delete pruned[sessionId];
      return { next: pruned, result: { status: "expired" }, changed: true };
    }
    if (
      hit.state === "binding" &&
      typeof hit.claimExpiresAt === "number" &&
      hit.claimExpiresAt > now
    ) {
      return { next: pruned, result: { status: "in_progress" }, changed: false };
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
  });
}

/**
 * Release an active `binding` claim back to `pending` ONLY if still owned by `claimToken`,
 * so a transient write or runner startup failure remains cleanly retryable.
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

export async function deleteWeixinQrSession(
  sessionId: string,
  accountId: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<void> {
  const now = Date.now();
  await mutateSessionsCas(repo, accountId, (dict) => {
    const pruned = pruneDict(dict, now);
    const hit = pruned[sessionId];
    if (!hit || hit.state === "completed") {
      return { next: pruned, result: undefined, changed: Object.keys(pruned).length !== Object.keys(dict).length };
    }
    delete pruned[sessionId];
    return { next: pruned, result: undefined, changed: true };
  });
}
