import { isSourceSetupHost } from "./source-setup-host";
import { verifiedTailnet } from "./tailnet-media";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import { REMOTE_INGRESS_HEADER, REMOTE_INGRESS_VALUE, REMOTE_SESSION_COOKIE, publicScope, isRemoteRequest, resolveVirtualEmbyRoute } from "./request-boundary";
import { normalizeEmbyOrigin } from "./emby-endpoints";

const digest = (value: string) => createHash("sha256").update(value).digest();
export const deviceKey = (id: string) => digest(id).toString("base64url");

export function browserLabel(agent: string) {
  const platform = /iPhone/.test(agent) ? "iPhone" : /iPad/.test(agent) ? "iPad" : /Android/.test(agent) ? "Android"
    : /Windows/.test(agent) ? "Windows" : /Macintosh/.test(agent) ? "Mac" : /Linux/.test(agent) ? "Linux" : "";
  const browser = /Edg\//.test(agent) ? "Edge" : /Firefox|FxiOS/.test(agent) ? "Firefox" :
    /Chrome|CriOS/.test(agent) ? "Chrome" : /Safari/.test(agent) ? "Safari" : "浏览器";
  return [browser, platform].filter(Boolean).join(" · ");
}

/** Only a direct LAN request may update the saved LAN address. */
export function localControlOrigin(h: Headers) {
  if (isRemoteRequest(h) || !h.get("host")) return null;
  const host = h.get("host")!;
  const proto = h.get("x-forwarded-proto") === "https" ? "https:" : "http:";
  return normalizeEmbyOrigin(proto + "//" + host, "lan");
}

export function advertisedLanOrigin(origin: string | null | undefined) {
  const lan = normalizeEmbyOrigin(origin, "lan");
  if (!lan || isRemoteRequest(new Headers({ host: new URL(lan).host }))) return null;
  return /^(?:localhost$|.*\.localhost$|127\.|\[::1\]$)/.test(new URL(lan).hostname) ? null : lan;
}

// The approval browser can be remote. The helper still connects from the host
// or LAN with its own short-lived proof, never using the public web address.
export function sourceAgentOrigin(h: Headers) {
  const local = localControlOrigin(h);
  if (local && isSourceSetupHost(new URL(local).hostname)) return local;
  if (!verifiedTailnet(h) && !publicScope(h) && !local) return null;
  const configured = normalizeEmbyOrigin(process.env.MEDIA_TRACK_LAN_ORIGIN, "lan");
  if (configured && isSourceSetupHost(new URL(configured).hostname)) return configured;
  return normalizeEmbyOrigin("http://127.0.0.1:" + (process.env.PORT || "3000"), "lan");
}

export async function remoteBrowsers(repo: WorkflowRepository, current?: string) {
  const sessions = await repo.listRemoteSessions(DEFAULT_ACCOUNT_ID, new Date().toISOString());
  return sessions.flatMap(s => s.remoteDevice && s.remoteEntry && s.remoteOrigin && deviceKey(s.id) !== current
    ? [{ key: deviceKey(s.id), label: s.remoteDevice, entry: s.remoteEntry, origin: s.remoteOrigin,
        createdAt: s.createdAt, expiresAt: s.expiresAt }] : []);
}

export async function revokeRemoteBrowsers(repo: WorkflowRepository, target: { key: string } | { entry: "opentunnel" }) {
  const sessions = await repo.listRemoteSessions(DEFAULT_ACCOUNT_ID, new Date().toISOString());
  for (const session of sessions) {
    if ("key" in target ? deviceKey(session.id) === target.key : session.remoteEntry === target.entry)
      await repo.deleteSession(session.id);
  }
}

// Independent of the Next.js matcher. A missing session may reach only the login
// surface, build assets and native player handlers with their own Emby auth.
export async function authorizeRemoteRequest(req: Pick<IncomingMessage, "url" | "method" | "headers">,
  verify: (signed: string) => Promise<boolean>): Promise<boolean | "login"> {
  if (![REMOTE_INGRESS_VALUE, "proxy"].includes(String(req.headers[REMOTE_INGRESS_HEADER]))) return false;
  const path = req.url?.split("?", 1)[0] ?? "";
  const read = req.method === "GET" || req.method === "HEAD";
  const action = req.headers["next-action"] !== undefined;
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  if (resolveVirtualEmbyRoute(path) !== null) return !action;
  if (!action && read && (["/login", "/favicon.ico", "/icon.svg", "/cinema-sky.avif", "/api/auth/bootstrap"].includes(path) ||
      path.startsWith("/_next/static/"))) return true;
  // Logout is idempotent: a lost response must be retryable after deletion.
  if (!action && req.method === "POST" && ["/api/auth/login", "/api/auth/logout"].includes(path)) return true;
  const prefix = REMOTE_SESSION_COOKIE + "=";
  const cookies = (req.headers.cookie ?? "").split(";").map(v => v.trim()).filter(v => v.startsWith(prefix));
  if (cookies.length === 1 && await verify(cookies[0]!.slice(prefix.length))) return true;
  return read && !action && !path.startsWith("/api/") ? "login" : false;
}
