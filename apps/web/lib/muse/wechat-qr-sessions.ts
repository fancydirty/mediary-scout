/**
 * Ephemeral in-memory WeChat QR login session store mounted on `globalThis`
 * so `/api/channels/wechat/qr/start` and `/api/channels/wechat/qr/poll` share
 * state across Next.js route bundles. Strictly scoped by `accountId` with 5-min TTL.
 */

import { randomBytes } from "node:crypto";

export interface WeixinQrLoginSession {
  sessionId: string;
  accountId: string;
  qrcode: string;
  currentBaseUrl: string;
  createdAt: number;
  expiresAt: number;
}

const SESSION_TTL_MS = 5 * 60 * 1000;
const MAX_SESSIONS = 32;
const STORE_KEY = Symbol.for("mediary-scout.wx-qr-sessions");

function getMap(): Map<string, WeixinQrLoginSession> {
  const g = globalThis as typeof globalThis & {
    [STORE_KEY]?: Map<string, WeixinQrLoginSession>;
  };
  g[STORE_KEY] ??= new Map();
  return g[STORE_KEY];
}

function prune(now = Date.now()): void {
  const map = getMap();
  for (const [id, s] of map) {
    if (s.expiresAt <= now) map.delete(id);
  }
  while (map.size > MAX_SESSIONS) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}

export function createWeixinQrSession(params: {
  accountId: string;
  qrcode: string;
  baseUrl: string;
}): WeixinQrLoginSession {
  const now = Date.now();
  prune(now);
  const sessionId = `wxqr_${randomBytes(12).toString("hex")}`;
  const session: WeixinQrLoginSession = {
    sessionId,
    accountId: params.accountId,
    qrcode: params.qrcode,
    currentBaseUrl: params.baseUrl,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };
  getMap().set(sessionId, session);
  return session;
}

export function getWeixinQrSessionForAccount(
  sessionId: string,
  accountId: string,
): WeixinQrLoginSession | null {
  const now = Date.now();
  prune(now);
  const s = getMap().get(sessionId);
  if (!s || s.accountId !== accountId || s.expiresAt <= now) {
    return null;
  }
  return s;
}

export function updateWeixinQrSessionBaseUrl(sessionId: string, nextBaseUrl: string): void {
  const s = getMap().get(sessionId);
  if (s) s.currentBaseUrl = nextBaseUrl;
}

export function deleteWeixinQrSession(sessionId: string): void {
  getMap().delete(sessionId);
}
