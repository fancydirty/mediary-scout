import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import QRCode from "qrcode";
import {
  PIKPAK_SCOPES, PikPakDeviceLogin, PikPakDeviceUnsupported, exchangePikPakCode, pikPakClientId, type PikPakTokens,
} from "@media-track/workflow";

type Grant =
  | { mode: "device"; deviceCode: string; nextPoll: number }
  | { mode: "pkce"; state: string; verifier: string; redirectUri: string; code?: string };
type Login = {
  accountId: string; expected: string | undefined; clientId: string; expiresAt: number;
  interval: number; grant: Grant; busy?: boolean;
};

// Next routes may have separate module graphs. Never put the device grant or
// PKCE verifier in a URL, the browser, a persistent store or a sync envelope.
const logins = (globalThis as typeof globalThis & {
  __mediaryPikPakLogins?: Map<string, Login>;
}).__mediaryPikPakLogins ??= new Map<string, Login>();
const secret = () => randomBytes(32).toString("base64url");
const loopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d+)?$/;
const remoteCallback = "https://mediaryscout.app/oauth/pikpak/callback";

function pkce(origin: string, clientId: string) {
  const automatic = loopback.test(origin);
  const redirectUri = automatic ? origin.replace("localhost", "127.0.0.1") + "/api/auth/pikpak/callback" : remoteCallback;
  const state = secret(), verifier = secret();
  const url = new URL("https://mypikpak.com/drive/auth-center");
  url.search = new URLSearchParams({
    client_id: clientId, scope: PIKPAK_SCOPES, response_type: "code", redirect_uri: redirectUri, state,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  return {
    grant: { mode: "pkce", state, verifier, redirectUri } as const,
    verificationUrl: url.href, automatic, interval: 2, expiresAt: Date.now() + 600_000,
  };
}

async function authorize(origin: string, clientId: string, signal: AbortSignal) {
  const device = new PikPakDeviceLogin({ clientId });
  try {
    const code = await device.start(signal);
    const expiresAt = Date.now() + Math.min(600, code.expiresIn) * 1000;
    // Issuing a code does not imply this client may redeem it. Respect the
    // first polling interval and check before presenting a potentially dead QR.
    if (code.interval >= code.expiresIn || code.interval > 30) return pkce(origin, clientId);
    await delay(code.interval * 1000, undefined, { signal });
    const poll = await device.poll(code.deviceCode);
    if (poll.status === "unsupported") return pkce(origin, clientId);
    if (poll.status !== "pending" && poll.status !== "slow_down") throw new Error("PIKPAK_DEVICE_NOT_PENDING");
    const interval = code.interval + (poll.status === "slow_down" ? 5 : 0);
    return {
      grant: { mode: "device", deviceCode: code.deviceCode, nextPoll: Date.now() + interval * 1000 } as const,
      verificationUrl: code.verificationUrl, userCode: code.userCode, interval, expiresAt,
    };
  } catch (error) {
    if (error instanceof PikPakDeviceUnsupported) return pkce(origin, clientId);
    throw error;
  }
}

export async function startPikPakLogin(accountId: string, expected: string | undefined, origin: string, signal: AbortSignal) {
  const clientId = pikPakClientId();
  const { grant, expiresAt, interval, ...publicFields } = await authorize(origin, clientId, signal);
  const image = await QRCode.toDataURL(publicFields.verificationUrl, { width: 328, margin: 2 });
  signal.throwIfAborted();
  const sessionId = secret();
  const ttl = expiresAt - Date.now();
  for (const [id, row] of logins) if (row.expiresAt <= Date.now()) logins.delete(id);
  const own = [...logins].filter(([, row]) => row.accountId === accountId && !row.busy);
  if (own.length >= 8) logins.delete(own[0]![0]);
  if (ttl <= 0 || logins.size >= 256) throw new Error("PIKPAK_LOGIN_UNAVAILABLE");
  logins.set(sessionId, { accountId, clientId, expected, expiresAt, interval, grant });
  setTimeout(() => logins.delete(sessionId), ttl).unref();
  return { sessionId, mode: grant.mode, image, interval, expiresIn: Math.ceil(ttl / 1000), ...publicFields };
}

function callbackCode(url: URL, grant: Extract<Grant, { mode: "pkce" }>): string | null {
  const params = url.searchParams;
  const code = params.get("code");
  if (url.username || url.password || url.hash || url.origin + url.pathname !== grant.redirectUri ||
      params.has("error") || params.getAll("state").length !== 1 || params.get("state") !== grant.state ||
      params.getAll("code").length !== 1 || !code || code.length > 4096 || /[\s\0]/.test(code)) return null;
  return code;
}

/** An external desktop browser has no Mediary session. It may only deliver
 * a one-use code. Exchange and binding still need the initiating account. */
export function deliverPikPakCallback(origin: string, search: string) {
  if (!loopback.test(origin)) return false;
  const url = new URL("/api/auth/pikpak/callback" + search, origin);
  for (const { grant, expiresAt } of logins.values()) {
    if (grant.mode !== "pkce" || grant.code || expiresAt <= Date.now()) continue;
    const code = callbackCode(url, grant);
    if (code) {
      grant.code = code;
      return true;
    }
  }
  return false;
}

export type PikPakLoginResult = { status: "confirmed"; tokens: PikPakTokens; expected: string | undefined }
  | { status: "pending"; interval: number } | { status: "expired" | "denied" | "invalid_callback" };

export async function pollPikPakLogin(accountId: string, id: string, callbackUrl?: string): Promise<PikPakLoginResult> {
  const row = logins.get(id);
  if (!row || row.accountId !== accountId || row.expiresAt <= Date.now()) return { status: "expired" };
  const { grant, clientId, expected } = row;
  const pending = () => ({ status: "pending" as const, interval: row.interval });
  if (row.busy) return pending();
  if (grant.mode === "pkce") {
    const code = callbackUrl ? URL.canParse(callbackUrl) && callbackCode(new URL(callbackUrl), grant) : grant.code;
    if (!code) return callbackUrl ? { status: "invalid_callback" } : pending();
    logins.delete(id);
    const tokens = await exchangePikPakCode({ code, redirectUri: grant.redirectUri, verifier: grant.verifier }, { clientId });
    return { status: "confirmed", tokens, expected };
  }
  if (Date.now() < grant.nextPoll) return pending();
  row.busy = true;
  try {
    const result = await new PikPakDeviceLogin({ clientId }).poll(grant.deviceCode);
    if (result.status === "pending" || result.status === "slow_down") {
      if (result.status === "slow_down") row.interval += 5;
      grant.nextPoll = Date.now() + row.interval * 1000;
      return pending();
    }
    logins.delete(id);
    if (result.status === "confirmed") return {
      status: "confirmed", tokens: { accessToken: result.accessToken, refreshToken: result.refreshToken }, expected,
    };
    return { status: result.status === "expired" ? "expired" : "denied" };
  } catch (error) {
    // A lost reply may have consumed this one-use grant.
    logins.delete(id);
    throw error;
  } finally {
    row.busy = false;
  }
}
