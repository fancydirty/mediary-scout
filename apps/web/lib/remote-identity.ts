import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { DEFAULT_ACCOUNT_ID, hashPassword, type WorkflowRepository } from "@media-track/workflow";
import { REMOTE_INGRESS_HEADER, REMOTE_INGRESS_VALUE, TAILNET_INGRESS, TAILNET_DEVICE_PREFIX, sessionCookieName, isRemoteRequest, resolveVirtualEmbyRoute } from "./request-boundary";
import { normalizeEmbyOrigin } from "./emby-endpoints";

export const PAIR_WINDOW_MS = 2 * 60_000;
const digest = (value: string) => createHash("sha256").update(value).digest();
const deviceKey = (id: string) => digest(id).toString("base64url");

export function browserLabel(agent: string) {
  const platform = /iPhone/.test(agent) ? "iPhone" : /iPad/.test(agent) ? "iPad" : /Android/.test(agent) ? "Android"
    : /Windows/.test(agent) ? "Windows" : /Macintosh/.test(agent) ? "Mac" : /Linux/.test(agent) ? "Linux" : "";
  const browser = /Edg\//.test(agent) ? "Edge" : /Firefox|FxiOS/.test(agent) ? "Firefox" :
    /Chrome|CriOS/.test(agent) ? "Chrome" : /Safari/.test(agent) ? "Safari" : "浏览器";
  return [browser, platform].filter(Boolean).join(" · ");
}

/** Management is a local action. Never infer trust from Forwarded or an advertised public origin. */
export function localControlOrigin(h: Headers) {
  if (isRemoteRequest(h) || !h.get("host")) return null;
  const host = h.get("host")!;
  const proto = h.get("x-forwarded-proto") === "https" ? "https:" : "http:";
  const origin = normalizeEmbyOrigin(proto + "//" + host, "lan");
  if (!origin) return null;
  if (/^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[fd7a:115c:a1e0:)/i.test(new URL(origin).hostname)) return null;
  return origin;
}

export async function setGeneratedPasswordIfNeeded(repo: WorkflowRepository): Promise<string | null> {
  const account = await repo.getAccountById(DEFAULT_ACCOUNT_ID);
  if (!account) throw new Error("owner unavailable");
  if (account.passwordHash) return null;
  const password = randomBytes(18).toString("base64url");
  if (!await repo.setInitialPassword(DEFAULT_ACCOUNT_ID, await hashPassword(password))) {
    throw new Error("credentials changed");
  }
  return password;
}

export async function remoteBrowsers(repo: WorkflowRepository, tailnet = false) {
  const sessions = await repo.listRemoteSessions(DEFAULT_ACCOUNT_ID, new Date().toISOString());
  return sessions.filter(s => !!s.remoteDevice && s.remoteDevice.startsWith(TAILNET_DEVICE_PREFIX) === tailnet)
    .map(s => ({ key: deviceKey(s.id), label: tailnet ? s.remoteDevice!.slice(TAILNET_DEVICE_PREFIX.length) : s.remoteDevice!, createdAt: s.createdAt, expiresAt: s.expiresAt }));
}
export async function revokeRemoteBrowsers(repo: WorkflowRepository, key?: string, tailnet = false) {
  const sessions = await repo.listRemoteSessions(DEFAULT_ACCOUNT_ID, new Date().toISOString());
  for (const session of sessions) {
    if (!session.remoteDevice || session.remoteDevice.startsWith(TAILNET_DEVICE_PREFIX) !== tailnet) continue;
    if (key === undefined || deviceKey(session.id) === key) await repo.deleteSession(session.id);
  }
}

/** Only one owner-issued invitation at a time. Digest only, local and lost at restart. */
export class BrowserPairing {
  private pending: {
    digest: Buffer; expires: number; passwordHash: string; origin: string;
    state: "waiting" | "redeeming" | "confirmed";
  } | null = null;

  status(now = Date.now()) {
    const ticket = this.pending;
    if (!ticket || ticket.expires <= now) return null;
    return { key: ticket.digest.toString("base64url"), confirmed: ticket.state === "confirmed" };
  }
  clear(key?: string) {
    if (key === undefined || key === this.pending?.digest.toString("base64url")) this.pending = null;
  }
  issue(origin: string, passwordHash: string, now = Date.now()) {
    if (!passwordHash) throw new Error("password required");
    const code = randomBytes(32).toString("base64url");
    const expires = now + PAIR_WINDOW_MS;
    this.pending = { digest: digest(code), expires, passwordHash, origin, state: "waiting" };
    return { url: origin + "/login#pair=" + code, expires, key: this.pending.digest.toString("base64url") };
  }
  take(code: string, origin: string, passwordHash: string, now = Date.now()): boolean {
    const ticket = this.pending;
    if (!ticket || ticket.state !== "waiting" || ticket.origin !== origin || ticket.expires <= now || ticket.passwordHash !== passwordHash ||
        code.length !== 43 || !timingSafeEqual(ticket.digest, digest(code))) return false;
    ticket.state = "redeeming";
    return true;
  }
  confirm(code: string) {
    const ticket = this.pending;
    if (ticket?.state === "redeeming" && timingSafeEqual(ticket.digest, digest(code))) ticket.state = "confirmed";
  }
}

// Independent of the Next.js matcher. A missing session may reach only the login
// surface, build assets and native player handlers with their own Emby auth.
export async function authorizeRemoteRequest(req: Pick<IncomingMessage, "url" | "method" | "headers">,
  verify: (signed: string) => Promise<boolean>): Promise<boolean | "login"> {
  const privateEntry = req.headers[REMOTE_INGRESS_HEADER] === TAILNET_INGRESS;
  if (!privateEntry && req.headers[REMOTE_INGRESS_HEADER] !== REMOTE_INGRESS_VALUE) return false;
  const path = req.url?.split("?", 1)[0] ?? "";
  const read = req.method === "GET" || req.method === "HEAD";
  const action = req.headers["next-action"] !== undefined;
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  if (resolveVirtualEmbyRoute(path) !== null) return !action;
  if (/^\/api\/(?:remote-access|tailnet|auth\/password)(?:\/|$)/i.test(path)) return false;
  if (privateEntry && /^\/api\/(?:sync|update|115|quark|uc|guangya|tianyi|pan123|llm|channels|agent|patrol)(?:\/|$)/i.test(path) &&
      (!read || path !== "/api/sync/status")) return false;
  if (!action && read && (path === "/login" || path === "/favicon.ico" || path === "/api/auth/bootstrap" || path.startsWith("/_next/static/"))) return true;
  if (!action && req.method === "POST" && (path === "/api/auth/login" || path === "/api/auth/pair")) return true;
  const prefix = sessionCookieName({
    has: key => req.headers[key] !== undefined,
    get: key => typeof req.headers[key] === "string" ? req.headers[key] : null,
  }) + "=";
  const cookies = (req.headers.cookie ?? "").split(";").map(v => v.trim()).filter(v => v.startsWith(prefix));
  if (cookies.length === 1 && await verify(cookies[0]!.slice(prefix.length))) return true;
  return read && !action && !path.startsWith("/api/") ? "login" : false;
}
