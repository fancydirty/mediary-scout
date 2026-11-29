/**
 * Durable WeChat QR login session store persisted per account in repository settings
 * (`channel:wx_qr_sessions`) via atomic compare-and-set. Survives rolling deploys,
 * multi-worker routing, and process restarts while strictly scoped by `accountId` (5-min TTL).
 */

import { randomBytes } from "node:crypto";
import type { WorkflowRepository } from "@media-track/workflow";
import { getWorkflowRepository } from "../workflow-runtime";

export interface WeixinQrLoginSession {
  sessionId: string;
  accountId: string;
  qrcode: string;
  currentBaseUrl: string;
  createdAt: number;
  expiresAt: number;
}

const SESSION_TTL_MS = 5 * 60 * 1000;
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

function pruneDict(
  dict: Record<string, WeixinQrLoginSession>,
  now: number,
): Record<string, WeixinQrLoginSession> {
  const valid = Object.entries(dict)
    .filter(([, s]) => s && typeof s.expiresAt === "number" && s.expiresAt > now)
    .sort(([, a], [, b]) => b.createdAt - a.createdAt)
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
  if (!s || s.accountId !== accountId || s.expiresAt <= now) {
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
    if (!hit || hit.accountId !== accountId) {
      return { next: pruned, result: undefined, changed: false };
    }
    pruned[sessionId] = { ...hit, currentBaseUrl: nextBaseUrl };
    return { next: pruned, result: undefined, changed: true };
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
    if (!(sessionId in pruned)) {
      return { next: pruned, result: undefined, changed: Object.keys(pruned).length !== Object.keys(dict).length };
    }
    delete pruned[sessionId];
    return { next: pruned, result: undefined, changed: true };
  });
}
