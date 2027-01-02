import { withResponseBodyTimeout } from "./fetch-with-timeout.js";

export const PIKPAK_CLIENT_ID = "0817de58-e724-49c4-850e-bdcb4af2f7ef";
export const PIKPAK_SCOPES = "openid files:read files:write files:manage cloud_download account";
const AUTH = "https://user.mypikpak.com/v1/auth/";
const verificationOrigins = new Set(["https://user.mypikpak.com", "https://mypikpak.com", "https://pikpak.ai"]);

export interface PikPakTokens {
  accessToken: string;
  refreshToken: string;
}

export class PikPakAuthError extends Error {
  override name = "PikPakAuthError";
  constructor() { super("PIKPAK_AUTH_FAILED: PikPak 登录已失效，请重新扫码授权。"); }
}

export const isPikPakAuthError = (error: unknown): error is PikPakAuthError => error instanceof PikPakAuthError;
export type PikPakFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface PikPakOAuthOptions {
  clientId?: string;
  fetchImpl?: PikPakFetch;
  timeoutMs?: number;
}

export interface PikPakDeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}

export type PikPakDevicePoll = { status: "pending" | "slow_down" | "expired" | "denied" | "unsupported" }
  | ({ status: "confirmed" } & PikPakTokens);

const positive = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
const field = (value: unknown) => typeof value === "string" && !/[\r\n\0]/.test(value) ? value.trim() : "";

export function pikPakClientId(override?: string): string {
  return override?.trim() || process.env.PIKPAK_CLIENT_ID?.trim() || PIKPAK_CLIENT_ID;
}

async function post(options: PikPakOAuthOptions, path: string, fields: Record<string, string>, signal?: AbortSignal) {
  return withResponseBodyTimeout(AUTH + path, {
    method: "POST", redirect: "manual", credentials: "omit", cache: "no-store",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: pikPakClientId(options.clientId), ...fields }).toString(),
    ...(signal && { signal }),
  }, options.timeoutMs ?? 20_000, async response => {
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    return { status: response.status, ok: response.ok, body: body ?? {} };
  }, options.fetchImpl);
}

function tokensFrom(body: Record<string, unknown>): PikPakTokens {
  const accessToken = field(body.access_token);
  const refreshToken = field(body.refresh_token);
  if (!accessToken || !refreshToken) throw new Error("PIKPAK_TOKEN_INVALID: 缺少授权凭据，请重新授权。");
  return { accessToken, refreshToken };
}

export async function refreshPikPakTokens(options: PikPakOAuthOptions, refreshToken: string): Promise<PikPakTokens> {
  // Once sent, a rotating grant must finish under its own deadline even if
  // the originating player has already closed.
  const { status, ok, body } = await post(options, "token", { grant_type: "refresh_token", refresh_token: refreshToken });
  if (!ok) {
    if ((status === 400 || status === 401) && body.error === "invalid_grant") throw new PikPakAuthError();
    throw new Error(`PIKPAK_REFRESH_FAILED: HTTP ${status}`);
  }
  return tokensFrom(body);
}

export async function exchangePikPakCode(input: { code: string; redirectUri: string; verifier: string },
  options: PikPakOAuthOptions = {}): Promise<PikPakTokens> {
  const { ok, status, body } = await post(options, "token", {
    grant_type: "authorization_code", code: input.code, redirect_uri: input.redirectUri, code_verifier: input.verifier,
  });
  if (!ok) throw new Error(`PIKPAK_CODE_EXCHANGE_FAILED: HTTP ${status}`);
  return tokensFrom(body);
}

export class PikPakDeviceUnsupported extends Error {}

export class PikPakDeviceLogin {
  constructor(private readonly options: PikPakOAuthOptions = {}) {}

  async start(signal?: AbortSignal): Promise<PikPakDeviceCode> {
    const { body, ok, status } = await post(this.options, "device/code", { scope: PIKPAK_SCOPES }, signal);
    if (!ok && (status === 400 || status === 403) &&
        (body.error === "unauthorized_client" || body.error === "permission_denied" || body.error === "unsupported_grant_type")) {
      throw new PikPakDeviceUnsupported();
    }
    const deviceCode = field(body.device_code), userCode = field(body.user_code);
    const complete = field(body.verification_uri_complete) || field(body.short_uri_complete);
    const raw = complete || field(body.verification_url) || field(body.verification_uri);
    const url = URL.canParse(raw) ? new URL(raw) : null;
    if (!ok || !deviceCode || !userCode || !url || !verificationOrigins.has(url.origin) || url.username || url.password) {
      throw new Error("PIKPAK_DEVICE_CODE_FAILED: 无法获取授权二维码。");
    }
    if (!complete) url.searchParams.set("user_code", userCode);
    return { deviceCode, userCode, verificationUrl: url.href,
      expiresIn: positive(body.expires_in, 300), interval: positive(body.interval, 5) };
  }

  async poll(deviceCode: string): Promise<PikPakDevicePoll> {
    const { ok, status, body } = await post(this.options, "token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode,
    });
    if (ok) return { status: "confirmed", ...tokensFrom(body) };
    if (status < 500) {
      if (body.error === "authorization_pending") return { status: "pending" };
      if (body.error === "slow_down" || status === 429) return { status: "slow_down" };
      if (body.error === "expired_token") return { status: "expired" };
      if (body.error === "access_denied") return { status: "denied" };
      // Some registered clients can mint device codes but cannot redeem them.
      if (body.error === "unsupported_grant_type" || body.error === "unauthorized_client" ||
        (status === 403 && body.error === "permission_denied")) return { status: "unsupported" };
    }
    throw new Error(`PIKPAK_DEVICE_TOKEN_FAILED: HTTP ${status}`);
  }
}
