/**
 * WeChat iLink Bot protocol client & resilient long-polling runner (MIT).
 *
 * Wire-compatible with Tencent's official MIT `@tencent-weixin/openclaw-weixin@2.4.10`
 * (zero external framework dependencies; uses native Node 22+ `fetch` & `node:crypto`),
 * eliminating ALL 8 bugs found in the unmaintained `wechat-ilink-client@0.1.0` wrapper:
 *  1. NEVER sets manual `Content-Length` header (prevents Node 24 `UND_ERR_INVALID_ARG` crash).
 *  2. Always sends `iLink-App-Id: "bot"`, `iLink-App-ClientVersion`, `X-WECHAT-UIN`, and `base_info`.
 *  3. Quotes 64-bit integer IDs (`message_id`/`msg_id`/`svr_id`/`seq`) before `JSON.parse`.
 *  4. Strictly inspects `resp.ret !== 0` / `resp.errcode !== 0` on `sendMessage` (never silent drop).
 *  5. Non-blocking 8-state QR login (`wait`, `scaned`, `scaned_but_redirect` w/ `*.weixin.qq.com`/
 *     `*.qq.com` whitelist, `need_verifycode`, `verify_code_blocked`, `expired`, `binded_redirect`, `confirmed`).
 *  6. Persists `get_updates_buf` + `context_tokens` + `allowFrom = [ownerUserId]` across restarts.
 *  7. `combineAbortSignals` aborts in-flight 35s `getUpdates` in milliseconds on `stop()`, with
 *     `notifyStart` / `notifyStop` lifecycle calls and single-retry `-14` -> `session_expired`.
 *  8. `WeixinConfigManager` 24h jittered `typing_ticket` cache, CJK-safe `StreamingMarkdownFilter`,
 *     and `upload_full_url`-preferred AES-128-ECB CDN image upload.
 */

import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { isPrivateOrReservedIp } from "../safe-external-url.js";
import type { ChannelTurnInput, ChannelTurnReply } from "./types.js";

export const DEFAULT_WEIXIN_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
export const WEIXIN_ILINK_APP_ID = "bot";
export const WEIXIN_CHANNEL_VERSION = "2.4.10";
// uint32 encoding of 2.4.10: (2 << 16) | (4 << 8) | 10 = 132106
export const WEIXIN_CLIENT_VERSION_UINT32 = String((2 << 16) | (4 << 8) | 10);
export const WEIXIN_SESSION_EXPIRED_ERRCODE = -14;
export const WEIXIN_BOT_TYPE_DEFAULT = "3";
export const WEIXIN_MESSAGE_TYPE_USER = 1;
export const WEIXIN_MESSAGE_TYPE_BOT = 2;
export const WEIXIN_MESSAGE_STATE_FINISH = 2;
export const WEIXIN_ITEM_TYPE_TEXT = 1;
export const WEIXIN_ITEM_TYPE_IMAGE = 2;
export const WEIXIN_TYPING_STATUS_START = 1;
export const WEIXIN_TYPING_STATUS_CANCEL = 2;

export interface WeixinCredentials {
  botToken: string;
  accountId: string;
  baseUrl: string;
  ownerUserId: string;
  routeTag?: string | undefined;
}

export type WeixinChannelRunState = "running" | "stopped" | "session_expired" | "error";

export interface WeixinChannelStatusSnapshot {
  state: WeixinChannelRunState;
  lastPollAt?: string | undefined;
  lastError?: string | undefined;
}

export interface WeixinContextTokenEntry {
  token: string;
  updatedAt: string;
}

export interface WeixinMessageItem {
  type?: number | undefined;
  text_item?: { text?: string | undefined } | undefined;
  image_item?: {
    media?: {
      encrypt_query_param?: string | undefined;
      aes_key?: string | undefined;
      encrypt_type?: number | undefined;
    };
    mid_size?: number | undefined;
  };
  ref_msg?: {
    title?: string | undefined;
    message_item?: { text_item?: { text?: string | undefined } };
  };
}

export interface WeixinInboundMessage {
  seq?: string | number | undefined;
  message_id?: string | number | undefined;
  from_user_id?: string | undefined;
  to_user_id?: string | undefined;
  client_id?: string | undefined;
  create_time_ms?: number | undefined;
  message_type?: number | undefined;
  message_state?: number | undefined;
  item_list?: WeixinMessageItem[] | undefined;
  context_token?: string | undefined;
}

export interface WeixinGetUpdatesResponse {
  ret?: number | undefined;
  errcode?: number | undefined;
  errmsg?: string | undefined;
  msgs?: WeixinInboundMessage[] | undefined;
  get_updates_buf?: string | undefined;
  longpolling_timeout_ms?: number | undefined;
}

export type WeixinQrPollStatus =
  | { status: "wait" }
  | { status: "scaned" }
  | { status: "scaned_but_redirect"; redirectBaseUrl: string }
  | { status: "need_verifycode" }
  | { status: "verify_code_blocked" }
  | { status: "expired" }
  | { status: "binded_redirect"; ownerUserId?: string | undefined }
  | { status: "confirmed"; credentials: WeixinCredentials };

/**
 * Quote large integer ID fields (`message_id`, `msg_id`, `svr_id`, `seq`) before `JSON.parse`
 * so 64-bit WeChat IDs (> Number.MAX_SAFE_INTEGER) never lose precision.
 */
export function parseWeixinApiJson<T>(rawText: string): T {
  const safeText = rawText.replace(
    /("(?:message_id|msg_id|svr_id|seq)"\s*:\s*)(-?\d{15,})(?=\s*[,}\]])/g,
    '$1"$2"',
  );
  return JSON.parse(safeText) as T;
}

/**
 * Strictly validate a WeChat iLink `redirect_host` against official Tencent domains
 * (`weixin.qq.com`, `qq.com`, and their subdomains) to prevent SSRF / token theft.
 */
export function isAllowedWeixinRedirectHost(rawHost: string): boolean {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\s/\\@?#]/.test(trimmed)) return false;
  const hostOnly = trimmed.replace(/:\d+$/, "");
  if (!hostOnly || !/^[a-z0-9.-]+$/.test(hostOnly) || hostOnly.includes("..")) return false;
  return (
    hostOnly === "weixin.qq.com" ||
    hostOnly.endsWith(".weixin.qq.com") ||
    hostOnly === "qq.com" ||
    hostOnly.endsWith(".qq.com")
  );
}

export function normalizeWeixinBaseUrl(raw?: string | null): string {
  const candidate = (raw ?? "").trim() || DEFAULT_WEIXIN_ILINK_BASE_URL;
  return candidate.replace(/\/+$/, "");
}

function randomWechatUinHeader(): string {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf8").toString("base64");
}

function buildWeixinHeaders(opts: {
  token?: string | undefined;
  routeTag?: string | undefined;
  includePostAuth?: boolean | undefined;
}): Record<string, string> {
  // NEVER set `Content-Length` manually (breaks Node 24 undici fetch!)
  const headers: Record<string, string> = {
    "iLink-App-Id": WEIXIN_ILINK_APP_ID,
    "iLink-App-ClientVersion": WEIXIN_CLIENT_VERSION_UINT32,
  };
  if (opts.routeTag?.trim()) {
    headers.SKRouteTag = opts.routeTag.trim();
  }
  if (opts.includePostAuth) {
    headers["Content-Type"] = "application/json";
    headers.AuthorizationType = "ilink_bot_token";
    headers["X-WECHAT-UIN"] = randomWechatUinHeader();
    if (opts.token?.trim()) {
      headers.Authorization = `Bearer ${opts.token.trim()}`;
    }
  }
  return headers;
}

function buildBaseInfo() {
  return {
    channel_version: WEIXIN_CHANNEL_VERSION,
    bot_agent: "Mediary/2.0",
  };
}

/** Combine an optional external AbortSignal with a per-request timeout signal. */
export function combineAbortSignals(external: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!external) return timeoutSignal;
  return AbortSignal.any([external, timeoutSignal]);
}

/**
 * CJK-safe Markdown filter for WeChat plain-text chat (aligned with openclaw-weixin):
 * - Strips markdown images `![alt](url)`
 * - Expands links `[label](url)` -> `label (url)`
 * - Removes heading hashes, bold `**`, strikethrough `~~`, inline code backticks
 * - Preserves underscores inside English identifiers and Chinese punctuation
 */
export function filterMarkdownForWeixin(markdown: string): string {
  let text = markdown.replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  // Strip images
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, "");
  // Convert fenced code blocks into clean indented blocks
  text = text.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (_m, code: string) => `\n${code.trim()}\n`);
  // Expand links
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)");
  // Headings -> clean uppercase/plain lines
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "【$1】");
  // Bullet normalization BEFORE single-asterisk italic stripping
  text = text.replace(/^[-*]\s+/gm, "• ");
  // Bold & strikethrough
  text = text.replace(/\*\*([^\n*]+?)\*\*/g, "$1");
  text = text.replace(/~~([^\n~]+?)~~/g, "$1");
  // Single-asterisk italic (including CJK `*中文斜体*`) without mangling math `3 * 4` or English underscores
  text = text.replace(/\*([^*\n]+?)\*/g, (match, inner: string) =>
    inner.trim() && !/^\s|\s$/.test(inner) ? inner : match,
  );
  // Inline code
  text = text.replace(/`([^`\n]+)`/g, "$1");
  // Collapse excessive blank lines
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return text;
}

export function chunkWeixinText(text: string, maxLen = 1800): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > maxLen) {
    let idx = rest.lastIndexOf("\n\n", maxLen);
    if (idx < Math.floor(maxLen * 0.4)) idx = rest.lastIndexOf("\n", maxLen);
    if (idx < Math.floor(maxLen * 0.4)) idx = maxLen;
    chunks.push(rest.slice(0, idx).trim());
    rest = rest.slice(idx).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

/** Start a non-blocking WeChat iLink QR login session (for Web Settings UI). */
export async function startWeixinQrLogin(opts?: {
  baseUrl?: string | undefined;
  botType?: string | undefined;
  localTokenList?: string[] | undefined;
  signal?: AbortSignal | undefined;
  routeTag?: string | undefined;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<{ qrcode: string; qrcodeUrl: string; baseUrl: string }> {
  const baseUrl = normalizeWeixinBaseUrl(opts?.baseUrl);
  const botType = opts?.botType ?? WEIXIN_BOT_TYPE_DEFAULT;
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  const url = `${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`;
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const attemptSignal = () => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return opts?.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  };

  let res = await fetchImpl(url, {
    method: "POST",
    headers: {
      ...buildWeixinHeaders({ routeTag: opts?.routeTag }),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      local_token_list: opts?.localTokenList ?? [],
      base_info: buildBaseInfo(),
    }),
    signal: attemptSignal(),
  });

  if (res.status === 405) {
    void res.body?.cancel?.().catch(() => undefined);
    res = await fetchImpl(url, {
      method: "GET",
      headers: buildWeixinHeaders({ routeTag: opts?.routeTag }),
      signal: attemptSignal(),
    });
  }

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`获取微信绑定二维码失败（HTTP ${res.status}）：${rawText.slice(0, 120)}`);
  }

  const data = parseWeixinApiJson<{
    ret?: number;
    errcode?: number;
    errmsg?: string;
    qrcode?: string;
    qrcode_img_content?: string;
  }>(rawText);

  if ((typeof data.ret === "number" && data.ret !== 0) || (typeof data.errcode === "number" && data.errcode !== 0)) {
    throw new Error(`微信二维码接口返回异常（${data.errcode ?? data.ret}）：${data.errmsg ?? "未知错误"}`);
  }

  const qrcode = data.qrcode?.trim();
  const qrcodeUrl = data.qrcode_img_content?.trim();
  if (!qrcode || !qrcodeUrl) {
    throw new Error("微信二维码接口未返回有效的二维码内容");
  }

  return { qrcode, qrcodeUrl, baseUrl };
}

/** Single-shot non-blocking poll of a WeChat QR login session (complete 8-state machine). */
export async function pollWeixinQrStatus(opts: {
  baseUrl?: string | undefined;
  qrcode: string;
  verifyCode?: string | undefined;
  signal?: AbortSignal | undefined;
  routeTag?: string | undefined;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<WeixinQrPollStatus> {
  const baseUrl = normalizeWeixinBaseUrl(opts.baseUrl);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const qs = new URLSearchParams({ qrcode: opts.qrcode });
  if (opts.verifyCode?.trim()) {
    qs.set("verify_code", opts.verifyCode.trim());
  }
  const url = `${baseUrl}/ilink/bot/get_qrcode_status?${qs.toString()}`;

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: buildWeixinHeaders({ routeTag: opts.routeTag }),
      signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 15_000)]) : AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`查询微信扫码状态失败（HTTP ${res.status}）：${rawText.slice(0, 120)}`);
    }

    const data = parseWeixinApiJson<{
      status?: string;
      bot_token?: string;
      ilink_bot_id?: string;
      baseurl?: string;
      ilink_user_id?: string;
      redirect_host?: string;
    }>(rawText);

    switch (data.status) {
      case "scaned":
        return { status: "scaned" };
      case "scaned_but_redirect": {
        const host = data.redirect_host?.trim() ?? "";
        if (!isAllowedWeixinRedirectHost(host)) {
          throw new Error(`微信登录返回了不受信任的重定向域名：${host || "(empty)"}`);
        }
        return { status: "scaned_but_redirect", redirectBaseUrl: `https://${host}` };
      }
      case "need_verifycode":
        return { status: "need_verifycode" };
      case "verify_code_blocked":
        return { status: "verify_code_blocked" };
      case "expired":
        return { status: "expired" };
      case "binded_redirect":
        return {
          status: "binded_redirect",
          ...(data.ilink_user_id ? { ownerUserId: data.ilink_user_id } : {}),
        };
      case "confirmed": {
        const botToken = data.bot_token?.trim();
        const accountId = data.ilink_bot_id?.trim();
        const ownerUserId = data.ilink_user_id?.trim();
        if (!botToken || !accountId || !ownerUserId) {
          throw new Error("微信扫码已确认，但未返回完整凭证信息");
        }
        const confirmedBase = data.baseurl?.trim()
          ? normalizeWeixinBaseUrl(data.baseurl)
          : baseUrl;
        // Validate confirmed baseUrl hostname too if redirected
        try {
          const parsed = new URL(confirmedBase);
          if (parsed.protocol !== "https:" || !isAllowedWeixinRedirectHost(parsed.host)) {
            throw new Error(`不受信任的微信服务地址：${confirmedBase}`);
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("不受信任")) throw err;
          throw new Error(`无效的微信服务地址：${confirmedBase}`);
        }
        return {
          status: "confirmed",
          credentials: {
            botToken,
            accountId,
            baseUrl: confirmedBase,
            ownerUserId,
            ...(opts.routeTag ? { routeTag: opts.routeTag } : {}),
          },
        };
      }
      case "wait":
      default:
        return { status: "wait" };
    }
  } catch (err) {
    opts.signal?.throwIfAborted();
    // Long-poll timeout simply means "still waiting for scan"
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      return { status: "wait" };
    }
    throw err;
  }
}

/**
 * Low-level WeChat iLink API client.
 */
export class WeixinIlinkClient {
  private readonly creds: WeixinCredentials;
  private readonly fetchImpl: typeof fetch;

  constructor(creds: WeixinCredentials, fetchImpl: typeof fetch = globalThis.fetch) {
    this.creds = { ...creds, baseUrl: normalizeWeixinBaseUrl(creds.baseUrl) };
    this.fetchImpl = fetchImpl;
  }

  private async postApi<T>(
    endpoint: string,
    payload: Record<string, unknown>,
    opts: { timeoutMs: number; signal?: AbortSignal | undefined },
  ): Promise<T> {
    const url = `${this.creds.baseUrl}/${endpoint.replace(/^\/+/, "")}`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: buildWeixinHeaders({
        token: this.creds.botToken,
        routeTag: this.creds.routeTag,
        includePostAuth: true,
      }),
      body: JSON.stringify({
        ...payload,
        base_info: buildBaseInfo(),
      }),
      signal: combineAbortSignals(opts.signal, opts.timeoutMs),
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`WeChat iLink ${endpoint} HTTP ${res.status}: ${rawText.slice(0, 160)}`);
    }
    return parseWeixinApiJson<T>(rawText);
  }

  async notifyStart(signal?: AbortSignal): Promise<void> {
    await this.postApi("ilink/bot/msg/notifystart", {}, { timeoutMs: 5_000, signal });
  }

  async notifyStop(): Promise<void> {
    // Independent 5s timeout so shutdown cleanly notifies iLink even after main signal aborts
    await this.postApi("ilink/bot/msg/notifystop", {}, { timeoutMs: 5_000 });
  }

  async getUpdates(getUpdatesBuf: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<WeixinGetUpdatesResponse> {
    return this.postApi<WeixinGetUpdatesResponse>(
      "ilink/bot/getupdates",
      { get_updates_buf: getUpdatesBuf },
      { timeoutMs: opts?.timeoutMs ?? 35_000, signal: opts?.signal },
    );
  }

  async getConfig(ilinkUserId: string, contextToken?: string, signal?: AbortSignal): Promise<{ typing_ticket?: string }> {
    const resp = await this.postApi<{ ret?: number; errcode?: number; errmsg?: string; typing_ticket?: string }>(
      "ilink/bot/getconfig",
      {
        ilink_user_id: ilinkUserId,
        ...(contextToken ? { context_token: contextToken } : {}),
      },
      { timeoutMs: 10_000, signal },
    );
    if ((typeof resp.ret === "number" && resp.ret !== 0) || (typeof resp.errcode === "number" && resp.errcode !== 0)) {
      throw new Error(`getconfig failed (${resp.errcode ?? resp.ret}): ${resp.errmsg ?? ""}`);
    }
    return resp;
  }

  async sendTyping(params: {
    ilinkUserId: string;
    typingTicket: string;
    status: 1 | 2;
    signal?: AbortSignal | undefined;
  }): Promise<void> {
    await this.postApi(
      "ilink/bot/sendtyping",
      {
        ilink_user_id: params.ilinkUserId,
        typing_ticket: params.typingTicket,
        status: params.status,
      },
      { timeoutMs: 8_000, signal: params.signal },
    );
  }

  /**
   * Send a single message item (strictly checks `ret !== 0` / `errcode !== 0` so failed sends NEVER silently drop!).
   */
  async sendMessage(params: {
    toUserId: string;
    contextToken?: string | undefined;
    itemList: WeixinMessageItem[];
    clientId?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<{ clientId: string }> {
    const clientId = params.clientId ?? `m2_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const resp = await this.postApi<{ ret?: number; errcode?: number; errmsg?: string }>(
      "ilink/bot/sendmessage",
      {
        msg: {
          from_user_id: "",
          to_user_id: params.toUserId,
          client_id: clientId,
          message_type: WEIXIN_MESSAGE_TYPE_BOT,
          message_state: WEIXIN_MESSAGE_STATE_FINISH,
          item_list: params.itemList,
          ...(params.contextToken ? { context_token: params.contextToken } : {}),
        },
      },
      { timeoutMs: 15_000, signal: params.signal },
    );

    if ((typeof resp.ret === "number" && resp.ret !== 0) || (typeof resp.errcode === "number" && resp.errcode !== 0)) {
      throw new Error(
        `微信发送消息失败（${resp.errcode ?? resp.ret}）：${resp.errmsg ?? "接口拒绝该消息"}`,
      );
    }
    return { clientId };
  }

  async sendTextMessage(params: {
    toUserId: string;
    text: string;
    contextToken?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<void> {
    const chunks = chunkWeixinText(params.text);
    for (const chunk of chunks) {
      await this.sendMessage({
        toUserId: params.toUserId,
        contextToken: params.contextToken,
        itemList: [{ type: WEIXIN_ITEM_TYPE_TEXT, text_item: { text: chunk } }],
        signal: params.signal,
      });
    }
  }

  /**
   * Upload AES-128-ECB encrypted image to WeChat CDN (`upload_full_url` preferred over legacy `upload_param`)
   * and send as an independent `IMAGE` message (per openclaw-weixin protocol: text & image are separate sends).
   */
  async sendImageMessage(params: {
    toUserId: string;
    imageBytes: Buffer;
    contextToken?: string | undefined;
    cdnBaseUrl?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<void> {
    const aesKey = randomBytes(16);
    const cipher = createCipheriv("aes-128-ecb", aesKey, null);
    const encrypted = Buffer.concat([cipher.update(params.imageBytes), cipher.final()]);
    const rawMd5 = createHash("md5").update(params.imageBytes).digest("hex");
    const filekey = randomBytes(16).toString("hex");

    const uploadResp = await this.postApi<{
      ret?: number;
      errcode?: number;
      errmsg?: string;
      upload_full_url?: string;
      upload_param?: string;
    }>(
      "ilink/bot/getuploadurl",
      {
        filekey,
        media_type: 1, // IMAGE
        to_user_id: params.toUserId,
        rawsize: params.imageBytes.length,
        rawfilemd5: rawMd5,
        filesize: encrypted.length,
        no_need_thumb: true,
        aeskey: aesKey.toString("hex"),
      },
      { timeoutMs: 15_000, signal: params.signal },
    );

    if (
      (typeof uploadResp.ret === "number" && uploadResp.ret !== 0) ||
      (typeof uploadResp.errcode === "number" && uploadResp.errcode !== 0)
    ) {
      throw new Error(`获取微信图片上传地址失败（${uploadResp.errcode ?? uploadResp.ret}）：${uploadResp.errmsg ?? ""}`);
    }

    let uploadUrl = uploadResp.upload_full_url?.trim() ?? "";
    if (uploadUrl) {
      try {
        const u = new URL(uploadUrl);
        const host = u.hostname.toLowerCase().replace(/\.+$/, "");
        const isSafeTencentCdn =
          isAllowedWeixinRedirectHost(host) ||
          host.endsWith(".qpic.cn") ||
          host.endsWith(".myqcloud.com");
        if (
          u.protocol !== "https:" ||
          !host ||
          host === "localhost" ||
          host.endsWith(".local") ||
          host.endsWith(".internal") ||
          isPrivateOrReservedIp(host.replace(/^\[|\]$/g, "")) ||
          !isSafeTencentCdn
        ) {
          uploadUrl = "";
        }
      } catch {
        uploadUrl = "";
      }
    }
    if (!uploadUrl && uploadResp.upload_param?.trim()) {
      const cdnBase = (params.cdnBaseUrl ?? "https://novac2c.cdn.weixin.qq.com/c2c").replace(/\/+$/, "");
      uploadUrl = `${cdnBase}/upload?encrypted_query_param=${encodeURIComponent(uploadResp.upload_param.trim())}&filekey=${encodeURIComponent(filekey)}`;
    }
    if (!uploadUrl) {
      throw new Error("微信图片上传接口未返回 upload_full_url 或 upload_param");
    }

    const cdnRes = await this.fetchImpl(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(encrypted),
      signal: combineAbortSignals(params.signal, 25_000),
    });
    if (!cdnRes.ok) {
      throw new Error(`微信 CDN 图片上传失败（HTTP ${cdnRes.status}）`);
    }

    const downloadParam = cdnRes.headers.get("x-encrypted-param")?.trim() || uploadResp.upload_param?.trim() || "";
    if (!downloadParam) {
      throw new Error("微信 CDN 未返回图片下载句柄（x-encrypted-param）");
    }

    await this.sendMessage({
      toUserId: params.toUserId,
      contextToken: params.contextToken,
      itemList: [
        {
          type: WEIXIN_ITEM_TYPE_IMAGE,
          image_item: {
            media: {
              encrypt_query_param: downloadParam,
              aes_key: Buffer.from(aesKey.toString("hex"), "utf8").toString("base64"),
              encrypt_type: 1,
            },
            mid_size: encrypted.length,
          },
        },
      ],
      signal: params.signal,
    });
  }
}

/**
 * 24-hour jittered cache + exponential backoff for `typing_ticket` (openclaw-weixin `WeixinConfigManager` pattern).
 */
export class WeixinConfigManager {
  private readonly cache = new Map<
    string,
    { ticket: string; nextFetchAt: number; retryDelayMs: number }
  >();
  private readonly client: WeixinIlinkClient;

  constructor(client: WeixinIlinkClient) {
    this.client = client;
  }

  async getTypingTicket(
    ilinkUserId: string,
    contextToken?: string,
    signal?: AbortSignal,
    nowMs = Date.now(),
  ): Promise<string | null> {
    const entry = this.cache.get(ilinkUserId);
    if (entry && entry.nextFetchAt > nowMs) {
      return entry.ticket || null;
    }

    try {
      const res = await this.client.getConfig(ilinkUserId, contextToken, signal);
      const ticket = res.typing_ticket?.trim() ?? "";
      // 18h..24h jittered TTL to avoid thundering herd
      const jitterMs = Math.floor((18 + Math.random() * 6) * 60 * 60 * 1000);
      this.cache.set(ilinkUserId, {
        ticket,
        nextFetchAt: nowMs + jitterMs,
        retryDelayMs: 2_000,
      });
      return ticket || null;
    } catch {
      const nextDelay = Math.min((entry?.retryDelayMs ?? 2_000) * 2, 60 * 60 * 1000);
      this.cache.set(ilinkUserId, {
        ticket: entry?.ticket ?? "",
        nextFetchAt: nowMs + nextDelay,
        retryDelayMs: nextDelay,
      });
      return entry?.ticket || null;
    }
  }
}

function extractInboundText(msg: WeixinInboundMessage): string {
  const items = msg.item_list ?? [];
  const parts: string[] = [];
  for (const item of items) {
    if (item.type === WEIXIN_ITEM_TYPE_TEXT && item.text_item?.text?.trim()) {
      const refText = item.ref_msg?.message_item?.text_item?.text?.trim() || item.ref_msg?.title?.trim();
      if (refText) {
        parts.push(`[引用: ${refText.slice(0, 80)}]\n${item.text_item.text.trim()}`);
      } else {
        parts.push(item.text_item.text.trim());
      }
    }
  }
  return parts.join("\n").trim();
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface WeixinMuseBotOptions {
  credentials: WeixinCredentials;
  fetchImpl?: typeof fetch | undefined;
  /** Default 35_000 ms for long-poll; configurable for fast deterministic tests. */
  longPollTimeoutMs?: number | undefined;
  /** Delay before single `-14` recovery attempt (default 5_000 ms). */
  sessionRetryDelayMs?: number | undefined;
  getSyncBuf: () => Promise<string>;
  saveSyncBuf: (buf: string) => Promise<void>;
  getAllowFrom: () => Promise<string[]>;
  getContextToken: (wechatUserId: string) => Promise<string | undefined>;
  saveContextToken: (wechatUserId: string, token: string) => Promise<void>;
  onUserTurn: (input: ChannelTurnInput) => Promise<ChannelTurnReply>;
  onStatusChange?: ((snapshot: WeixinChannelStatusSnapshot) => Promise<void> | void) | undefined;
  resolvePosterBuffer?: ((posterPath: string) => Promise<Buffer | null>) | undefined;
}

export class WeixinMuseBot {
  readonly client: WeixinIlinkClient;
  private readonly configManager: WeixinConfigManager;
  private readonly opts: WeixinMuseBotOptions;
  private stopController = new AbortController();
  private loopPromise: Promise<void> | null = null;
  private loopActive = false;
  private stopping = false;

  constructor(opts: WeixinMuseBotOptions) {
    this.opts = opts;
    this.client = new WeixinIlinkClient(opts.credentials, opts.fetchImpl ?? globalThis.fetch);
    this.configManager = new WeixinConfigManager(this.client);
  }

  private async emitStatus(snapshot: WeixinChannelStatusSnapshot): Promise<void> {
    try {
      await this.opts.onStatusChange?.(snapshot);
    } catch {
      // Status write failures must not terminate the loop
    }
  }

  async sendTestMessage(text?: string): Promise<void> {
    const owner = this.opts.credentials.ownerUserId;
    const contextToken = await this.opts.getContextToken(owner);
    const body =
      text?.trim() || "🎬 巡影测试消息：你的微信影伴已连通，可以直接发片名聊天、查进度或回复「确认」入库。";
    await this.client.sendTextMessage({
      toUserId: owner,
      text: body,
      contextToken,
    });
  }

  start(): void {
    if (this.loopActive || this.loopPromise) return;
    this.stopping = false;
    if (this.stopController.signal.aborted) {
      this.stopController = new AbortController();
    }
    this.loopActive = true;
    const p = this.runLoop().finally(() => {
      this.loopActive = false;
      if (this.loopPromise === p) {
        this.loopPromise = null;
      }
    });
    this.loopPromise = p;
  }

  private async runLoop(): Promise<void> {
    try {
      await this.client.notifyStart(this.stopController.signal);
    } catch (err) {
      console.warn("[wechat-ilink] notifyStart warning:", err instanceof Error ? err.message : String(err));
    }

    let syncBuf = await this.opts.getSyncBuf();
    let pollTimeoutMs = this.opts.longPollTimeoutMs ?? 35_000;
    let consecutiveFailures = 0;
    let recoveredSessionOnce = false;

    await this.emitStatus({ state: "running", lastPollAt: new Date().toISOString() });

    while (!this.stopping && !this.stopController.signal.aborted) {
      try {
        const resp = await this.client.getUpdates(syncBuf, {
          timeoutMs: pollTimeoutMs,
          signal: this.stopController.signal,
        });

        const isSessionExpired =
          resp.errcode === WEIXIN_SESSION_EXPIRED_ERRCODE || resp.ret === WEIXIN_SESSION_EXPIRED_ERRCODE;

        if (isSessionExpired) {
          if (!recoveredSessionOnce) {
            recoveredSessionOnce = true;
            await sleepAbortable(this.opts.sessionRetryDelayMs ?? 5_000, this.stopController.signal);
            if (this.stopping || this.stopController.signal.aborted) break;
            try {
              await this.client.notifyStart(this.stopController.signal);
            } catch {
              // Proceed to verify with one follow-up getUpdates
            }
            continue;
          }
          await this.emitStatus({
            state: "session_expired",
            lastError: "微信登录凭证已过期，重新扫码即可恢复。",
          });
          break;
        }

        const isApiErr =
          (typeof resp.ret === "number" && resp.ret !== 0) ||
          (typeof resp.errcode === "number" && resp.errcode !== 0);
        if (isApiErr) {
          consecutiveFailures += 1;
          const waitMs = consecutiveFailures >= 3 ? 30_000 : 2_000;
          await this.emitStatus({
            state: "error",
            lastError: `微信通道同步异常（${resp.errcode ?? resp.ret}）：${resp.errmsg ?? "请稍候"}`,
          });
          await sleepAbortable(waitMs, this.stopController.signal);
          continue;
        }

        // Healthy poll!
        consecutiveFailures = 0;
        recoveredSessionOnce = false;
        if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
          pollTimeoutMs = Math.min(Math.max(resp.longpolling_timeout_ms, 5_000), 60_000);
        }

        await this.emitStatus({ state: "running", lastPollAt: new Date().toISOString() });

        let batchInterrupted = false;
        for (const msg of resp.msgs ?? []) {
          if (this.stopping || this.stopController.signal.aborted) {
            batchInterrupted = true;
            break;
          }
          await this.handleInboundMessage(msg);
        }

        // Commit the sync cursor ONLY after every message in the batch has been handled so a
        // mid-batch crash or shutdown replays unhandled messages (absorbed by inbound dedup).
        if (!batchInterrupted && !this.stopping && !this.stopController.signal.aborted) {
          if (resp.get_updates_buf && resp.get_updates_buf !== syncBuf) {
            syncBuf = resp.get_updates_buf;
            await this.opts.saveSyncBuf(syncBuf);
          }
        }
      } catch (err) {
        if (this.stopping || this.stopController.signal.aborted) break;
        // Normal long-poll idle timeout -> immediately start next poll!
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          continue;
        }
        consecutiveFailures += 1;
        const waitMs = consecutiveFailures >= 3 ? 30_000 : 2_000;
        await this.emitStatus({
          state: "error",
          lastError: `微信长轮询网络波动：${err instanceof Error ? err.message : String(err)}`,
        });
        await sleepAbortable(waitMs, this.stopController.signal);
      }
    }

    if (this.stopping) {
      await this.emitStatus({ state: "stopped" });
    }
  }

  private async handleInboundMessage(msg: WeixinInboundMessage): Promise<void> {
    if (msg.message_type !== WEIXIN_MESSAGE_TYPE_USER) return;
    const fromUserId = msg.from_user_id?.trim() ?? "";
    if (!fromUserId) return;

    const allowList = await this.opts.getAllowFrom();
    const effectiveAllow = allowList.length > 0 ? allowList : [this.opts.credentials.ownerUserId];
    if (!effectiveAllow.includes(fromUserId)) {
      console.warn(`[wechat-ilink] Ignoring message from unauthorized WeChat user ${fromUserId.slice(0, 8)}…`);
      return;
    }

    const contextToken = msg.context_token?.trim() || (await this.opts.getContextToken(fromUserId));
    if (msg.context_token?.trim()) {
      await this.opts.saveContextToken(fromUserId, msg.context_token.trim());
    }

    const text = extractInboundText(msg);
    if (!text) return;

    const externalMessageId = String(
      msg.message_id ?? msg.seq ?? msg.client_id ?? `${fromUserId}_${msg.create_time_ms ?? Date.now()}`,
    );

    const typingTicket = await this.configManager.getTypingTicket(
      fromUserId,
      contextToken,
      this.stopController.signal,
    );
    if (typingTicket) {
      await this.client
        .sendTyping({
          ilinkUserId: fromUserId,
          typingTicket,
          status: WEIXIN_TYPING_STATUS_START,
          signal: this.stopController.signal,
        })
        .catch(() => undefined);
    }

    try {
      const reply = await this.opts.onUserTurn({
        channel: "wechat",
        externalUserId: fromUserId,
        externalMessageId,
        text,
      });

      if (reply.deduplicated) return;

      const replyParts: string[] = [];
      const cleanMain = filterMarkdownForWeixin(reply.text);
      if (cleanMain) replyParts.push(cleanMain);

      if (reply.pendingConfirmation) {
        const pc = reply.pendingConfirmation;
        replyParts.push(
          [
            `【待你确认】《${pc.title}》${pc.year ? `(${pc.year})` : ""}`,
            pc.reason ? `说明：${pc.reason}` : "",
            "直接回复「确认」即可开始执行，回复「取消」则暂不执行（15 分钟内有效）。",
          ]
            .filter(Boolean)
            .join("\n"),
        );
      } else if (reply.choices && reply.choices.length > 0) {
        const lines = reply.choices.slice(0, 4).map(
          (c, i) => `${i + 1}. 《${c.title}》(${c.year}) — ${c.subtitle} [${c.inLibrary ? "片库已有" : "未入库"}]`,
        );
        replyParts.push(`${lines.join("\n")}\n\n直接回复序号（如 1、2）即可选中。`);
      }

      const finalText = replyParts.join("\n\n").trim() || "收到，已处理完毕。";
      await this.client.sendTextMessage({
        toUserId: fromUserId,
        text: finalText,
        contextToken,
        signal: this.stopController.signal,
      });

      // Optional poster image sent as a separate IMAGE message (per iLink protocol)
      const posterPath = reply.pendingConfirmation?.posterPath;
      if (posterPath && this.opts.resolvePosterBuffer) {
        try {
          const buf = await this.opts.resolvePosterBuffer(posterPath);
          if (buf && buf.length > 0) {
            await this.client.sendImageMessage({
              toUserId: fromUserId,
              imageBytes: buf,
              contextToken,
              signal: this.stopController.signal,
            });
          }
        } catch {
          // Poster send failure must not fail the text reply already delivered
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "影伴暂时繁忙，请稍后再试。";
      await this.client
        .sendTextMessage({
          toUserId: fromUserId,
          text: `抱歉，刚才处理失败了：${errMsg.slice(0, 180)}`,
          contextToken,
        })
        .catch(() => undefined);
    } finally {
      if (typingTicket) {
        await this.client
          .sendTyping({
            ilinkUserId: fromUserId,
            typingTicket,
            status: WEIXIN_TYPING_STATUS_CANCEL,
          })
          .catch(() => undefined);
      }
    }
  }

  /** Whether the long-polling runner loop is still active (cleared automatically on natural or terminal exit). */
  isActive(): boolean {
    return this.loopActive;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stopController.abort();
    const p = this.loopPromise;
    if (p) {
      await p.catch(() => undefined);
    }
    try {
      await this.client.notifyStop();
    } catch {
      // Best-effort notify_stop during shutdown
    }
  }
}
