import type { NotificationEvent, NotificationReport } from "./domain.js";
import { withRequestTimeout } from "./fetch-with-timeout.js";
import { formatReportPushText, landedSize, newlyObtainedSize } from "./notification-report.js";
import { getStorageBrand, isRegisteredStorageProvider } from "./storage-brands.js";

/** Human label for a drive in a push tag: the user-set nickname, else the brand
 *  name (115 网盘 / 夸克网盘). Mirrors the workspace switcher's fallback. Never
 *  throws — an unknown provider degrades to the raw provider string. */
export function driveDisplayName(drive: { provider: string; label: string | null }): string {
  const nickname = drive.label?.trim();
  if (nickname) return nickname;
  return isRegisteredStorageProvider(drive.provider) ? getStorageBrand(drive.provider).label : drive.provider;
}

/** Statuses that represent real files in the library (mirrors `apps/web/app/notifications/page.tsx`).
 *  A `no_coverage` / `failed` / `retrying` report landed nothing, so stamping a drive name on it
 *  (e.g. "来源网盘：天翼云盘" when the agent searched both Tianyi and Quark and found nothing)
 *  misleads the user into thinking only that one drive was searched (issue #359). */
const LANDED_REPORT_STATUSES = new Set(["acquired", "complete", "airing", "partial", "replaced"]);

/** Gate + resolution for the "which drive" push tag. Returns an EMPTY map when the
 *  account has < 2 drives (single-drive → no source tag anywhere). Otherwise maps
 *  each notification id to its source drive's display name. Entries whose drive is
 *  null/unknown (legacy run, drive unbound after the run, or the __unscoped__
 *  sentinel) or whose report status landed no files (`no_coverage` / `failed` /
 *  `retrying`) are omitted, not errored. When a multi-drive run stamped explicit
 *  `report.driveLabels`, those landed drive names take precedence over the queued
 *  `connectedStorageId`. */
export function resolveDriveSourceLabels(
  entries: Array<{
    connectedStorageId: string | null;
    notification: { id: string; report?: { status?: string; driveLabels?: string[] } };
  }>,
  drives: Array<{ id: string; provider: string; label: string | null }>,
): Map<string, string> {
  const labels = new Map<string, string>();
  if (drives.length < 2) {
    return labels;
  }
  const byId = new Map(drives.map((drive) => [drive.id, driveDisplayName(drive)]));
  for (const entry of entries) {
    const report = entry.notification.report;
    if (report?.status && !LANDED_REPORT_STATUSES.has(report.status)) {
      continue;
    }
    const reportDriveLabels = (report?.driveLabels ?? []).map((s) => s.trim()).filter(Boolean);
    if (reportDriveLabels.length > 0) {
      labels.set(entry.notification.id, reportDriveLabels.join("、"));
      continue;
    }
    const name = entry.connectedStorageId ? byId.get(entry.connectedStorageId) : undefined;
    if (name) {
      labels.set(entry.notification.id, name);
    }
  }
  return labels;
}

/**
 * Outbound push: the in-app feed is the source of truth; these channels are
 * delivery only. Every adapter is "HTTPS POST a token-bearing URL with
 * title + body" — the user picks whichever channels they configured, and a
 * delivery failure never affects workflow runs (collected, not thrown).
 */
export interface NotifyMessage {
  title: string;
  text: string;
  markdown?: string;
  url?: string;
  /** A poster/cover image — rendered inline (Server酱 markdown), as the icon
   *  (Bark), or the card thumbnail (企微 news). Absent → text-only. */
  imageUrl?: string;
}

/** TMDB's own CDN serves posters from the stored posterPath — no self-hosting. */
const TMDB_POSTER_BASE = "https://image.tmdb.org/t/p/w500";

/**
 * Render a notification report into one rich push message (L2): a poster image, a
 * structured Markdown body, and a tap-through link — each channel then uses what
 * it can (Server酱 markdown, Bark icon+url, 企微 news card, webhook full JSON),
 * degrading gracefully. The plain `text` stays the universal fallback. A poster
 * works without any domain (TMDB CDN); the link only appears when a public
 * `webBaseUrl` is configured (local dev has none → no link, poster stays).
 */
export function buildNotifyMessage(
  report: NotificationReport,
  opts?: { posterBaseUrl?: string; webBaseUrl?: string; sourceLabel?: string },
): NotifyMessage {
  const posterBase = (opts?.posterBaseUrl ?? TMDB_POSTER_BASE).replace(/\/$/, "");
  const head = report.seasonLabel
    ? `${report.titleName} ${report.seasonLabel}`
    : report.year
      ? `${report.titleName} (${report.year})`
      : report.titleName;
  const imageUrl = report.posterPath ? `${posterBase}${report.posterPath}` : undefined;
  const webBase = opts?.webBaseUrl?.replace(/\/$/, "");
  const url = webBase && report.tmdbId !== undefined ? `${webBase}/show/${report.tmdbId}` : undefined;

  // No poster in the body: Server酱's markdown image rendered full-bleed and the
  // user preferred the clean daily-digest layout (structured text only). The head
  // is NOT repeated as a heading either — every channel shows it as its own title
  // field. `imageUrl` is still emitted for channels with a NATIVE image slot
  // (Bark icon, 企微 news thumbnail), which aren't affected by this.
  const md: string[] = [];
  for (const line of report.lines) {
    md.push(`- ${line}`);
  }
  const size =
    report.newlyObtained.length > 0 ? (newlyObtainedSize(report) ?? landedSize(report)) : landedSize(report);
  if (size) {
    md.push(`- ${size.label}：${size.value}`);
  }
  if (report.landingDir) {
    md.push(`- 落盘：${report.landingDir}`);
  }
  if (report.newlyObtained.length > 0) {
    md.push(`- 本次新增：${report.newlyObtained.join("、")}`);
  }
  if (report.realMissing.length > 0) {
    md.push(`- 缺集：${report.realMissing.join("、")}`);
  }
  // Source drive — only the push layer passes this, and only when the account has
  // ≥2 drives mounted (single-drive → opts.sourceLabel absent → line omitted).
  if (opts?.sourceLabel) {
    md.push(`- 来源网盘：${opts.sourceLabel}`);
  }
  if (url) {
    md.push("", `[查看详情 →](${url})`);
  }

  const baseText = formatReportPushText(report);
  const text = opts?.sourceLabel ? `${baseText}\n📦 来源网盘：${opts.sourceLabel}` : baseText;

  return {
    title: head,
    text,
    markdown: md.join("\n"),
    ...(imageUrl ? { imageUrl } : {}),
    ...(url ? { url } : {}),
  };
}

export interface NotifyChannel {
  id: string;
  send(message: NotifyMessage): Promise<void>;
}

export const PUSH_CHANNEL_KEYS = ["bark", "serverchan", "wecom", "webhook"] as const;
export type PushChannelKey = (typeof PUSH_CHANNEL_KEYS)[number];
export type PushDelivery = { key: PushChannelKey; accepted: boolean; reason?: string };

const pushEnvironment = {
  bark: "MEDIA_TRACK_PUSH_BARK_KEY", serverchan: "MEDIA_TRACK_PUSH_SERVERCHAN_SENDKEY",
  wecom: "MEDIA_TRACK_PUSH_WECOM_WEBHOOK", webhook: "MEDIA_TRACK_PUSH_WEBHOOK_URL",
} as const;

export type NotifyFetch = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; body?: ReadableStream<Uint8Array> | null }>;

const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
export const PUSH_RECEIPT_MAX_BYTES = 16 * 1024;
const defaultFetch: NotifyFetch = (url, init) => fetch(url, { ...init, redirect: "error" });

class DeliveryFailure extends Error {}

function failureReason(error: unknown) {
  if (error instanceof DeliveryFailure) return error.message;
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    ? "等待回执超时" : "连接失败，请检查地址或网络";
}

/** Read at most one small JSON receipt. Provider descriptions may contain the
 * submitted credential or a read key, so no raw message leaves this function. */
async function readReceipt(body: ReadableStream<Uint8Array> | null | undefined, signal: AbortSignal) {
  if (!body) throw new DeliveryFailure("未收到有效回执");
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  let size = 0, text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PUSH_RECEIPT_MAX_BYTES) throw new DeliveryFailure("回执过长，无法确认");
      text += decoder.decode(value, { stream: true });
    }
    const receipt: unknown = JSON.parse(text + decoder.decode());
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) throw new Error();
    return receipt as Record<string, unknown>;
  } catch (error) {
    cancel();
    if (error instanceof DeliveryFailure) throw error;
    throw new DeliveryFailure("未收到有效回执");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function acceptedReceipt(key: Exclude<PushChannelKey, "webhook">, receipt: Record<string, unknown>) {
  if (key === "bark") return receipt.code === 200;
  if (key === "wecom") return receipt.errcode === 0;
  const data = receipt.data as Record<string, unknown> | undefined;
  return receipt.code === 0 && (receipt.errno === undefined || receipt.errno === 0) &&
    (data?.errno === undefined || data.errno === 0) &&
    (!data?.error || data.error === "SUCCESS");
}

function pushRequest(key: PushChannelKey, transport: NotifyFetch = defaultFetch) {
  return (url: string, init: Parameters<NotifyFetch>[1]) => withRequestTimeout(DEFAULT_HTTP_TIMEOUT_MS, init.signal, async signal => {
    const response = await transport(url, { ...init, signal });
    if (signal.aborted) {
      void response.body?.cancel().catch(() => undefined);
      throw new DeliveryFailure("等待回执超时");
    }
    if (!response.ok || response.status < 200 || response.status >= 300) {
      void response.body?.cancel().catch(() => undefined);
      throw new DeliveryFailure("端点返回 HTTP " + response.status);
    }
    if (key === "webhook") {
      void response.body?.cancel().catch(() => undefined);
      return;
    }
    const receipt = await readReceipt(response.body, signal);
    if (!acceptedReceipt(key, receipt)) throw new DeliveryFailure("渠道未确认接受，请检查凭据或额度");
  });
}

function barkPlainText(text: string): string {
  return text.replace(/^[-*] +/gm, "• ")
    .replace(/\*\*([^\n]+?)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1");
}

// Bark displays raw text. Only hide a link destination when tapping the
// notification already opens that same URL. Parentheses can be part of it.
function barkLinks(text: string, tapUrl?: string): string {
  const links = /!?\[([^\]\n]*)\]\((?=https?:\/\/)/gi;
  // Strip formatting across whole links, shielding URLs and any literal NULs in order.
  const protectedText: string[] = [];
  const protect = (value: string) => {
    protectedText.push(value);
    return "\0";
  };
  let result = "";
  let offset = 0;
  for (let match; (match = links.exec(text));) {
    let end = links.lastIndex;
    let depth = 1;
    for (; end < text.length && !/\s/.test(text[end]!); end++) {
      if (text[end] === "(") depth++;
      if (text[end] === ")" && --depth === 0) break;
    }
    if (depth !== 0) continue;
    const url = text.slice(links.lastIndex, end);
    result += text.slice(offset, match.index).replace(/\0/g, protect);
    result += [match[1]!.replace(/\0/g, protect), url === tapUrl ? "" : protect(url)].filter(Boolean).join(" ");
    offset = links.lastIndex = end + 1;
  }
  result += text.slice(offset).replace(/\0/g, protect);
  let index = 0;
  return barkPlainText(result).replace(/\0/g, () => protectedText[index++]!);
}

function barkBody({ text, title, url }: NotifyMessage): string {
  const plain = barkLinks(text.replace(/\r\n?/g, "\n"), url).trim();
  const [first, ...rest] = plain.split("\n");
  if (!first?.startsWith("📺")) return plain || title;
  const heading = first.slice("📺".length).trim();
  const plainTitle = barkPlainText(title).trim();
  // formatReportPushText omits the movie year that buildNotifyMessage appends.
  if (heading === plainTitle || heading === plainTitle.replace(/ \(\d{4}\)$/, "")) {
    return rest.join("\n").trim() || plain;
  }
  return plain;
}

/** Bark (iOS, APNs). 3-step user setup: install app, copy key, paste. */
export function createBarkChannel(options: {
  key: string;
  baseUrl?: string;
  basicAuth?: string;
  fetchImpl?: NotifyFetch;
}): NotifyChannel {
  const fetchImpl = pushRequest("bark", options.fetchImpl);
  const customBaseUrl = options.baseUrl?.trim().replace(/\/$/, "");
  const baseUrl = customBaseUrl || "https://api.day.app";
  const trimmedKey = options.key.trim();
  const endpoint = /^https?:\/\//i.test(trimmedKey)
    ? trimmedKey.replace(/\/+$/, "")
    : `${baseUrl}/${trimmedKey.replace(/^\/+/, "")}`;
  const authValue = options.basicAuth?.trim();
  let sendBasicAuth = false;
  if (authValue && customBaseUrl) {
    try {
      const baseOrigin = new URL(customBaseUrl).origin;
      const endpointOrigin = new URL(endpoint).origin;
      sendBasicAuth = baseOrigin === endpointOrigin && endpointOrigin !== "https://api.day.app";
    } catch {
      sendBasicAuth = false;
    }
  }
  const authHeader = sendBasicAuth
    ? { Authorization: `Basic ${Buffer.from(authValue!).toString("base64")}` }
    : {};
  return {
    id: "bark",
    async send(message) {
      await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeader },
        body: JSON.stringify({
          title: message.title,
          body: barkBody(message),
          group: "media-track",
          ...(message.url === undefined ? {} : { url: message.url }),
          ...(message.imageUrl === undefined ? {} : { icon: message.imageUrl }),
        }),
      });
    },
  };
}

/** Server酱 Turbo — lands in personal WeChat, zero app install. */
const SERVERCHAN_SEND_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function createServerChanChannel(options: {
  sendKey: string;
  fetchImpl?: NotifyFetch;
}): NotifyChannel {
  const sendKey = options.sendKey;
  if (!SERVERCHAN_SEND_KEY_RE.test(sendKey)) {
    throw new TypeError("Invalid ServerChan SendKey");
  }
  const fetchImpl = pushRequest("serverchan", options.fetchImpl);
  return {
    id: "serverchan",
    async send(message) {
      const body = new URLSearchParams({
        title: message.title,
        desp: message.markdown ?? message.text,
      });
      await fetchImpl(`https://sctapi.ftqq.com/${sendKey}.send`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: body.toString(),
      });
    },
  };
}

/** 企业微信群机器人 webhook. */
export function createWeComChannel(options: {
  webhookUrl: string;
  fetchImpl?: NotifyFetch;
}): NotifyChannel {
  const fetchImpl = pushRequest("wecom", options.fetchImpl);
  return {
    id: "wecom",
    async send(message) {
      const payload =
        // A poster + tap-through link → a 图文 (news) card: thumbnail + title + link.
        message.imageUrl !== undefined && message.url !== undefined
          ? {
              msgtype: "news",
              news: {
                articles: [
                  { title: message.title, description: message.text, url: message.url, picurl: message.imageUrl },
                ],
              },
            }
          : message.markdown !== undefined
            ? { msgtype: "markdown", markdown: { content: `**${message.title}**\n${message.markdown}` } }
            : { msgtype: "text", text: { content: `${message.title}\n${message.text}` } };
      await fetchImpl(options.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    },
  };
}

/** Power-user escape hatch: POST the whole message to any URL. */
export function createWebhookChannel(options: {
  url: string;
  fetchImpl?: NotifyFetch;
}): NotifyChannel {
  const fetchImpl = pushRequest("webhook", options.fetchImpl);
  return {
    id: "webhook",
    async send(message) {
      await fetchImpl(options.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(message),
      });
    },
  };
}

function createPushChannel(
  key: PushChannelKey,
  value: string,
  options: { barkBaseUrl?: string; barkBasicAuth?: string; fetchImpl?: NotifyFetch },
): NotifyChannel {
  const shared = options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl };
  switch (key) {
    case "bark":
      return createBarkChannel({
        key: value,
        ...(options.barkBaseUrl ? { baseUrl: options.barkBaseUrl } : {}),
        ...(options.barkBasicAuth ? { basicAuth: options.barkBasicAuth } : {}),
        ...shared,
      });
    case "serverchan":
      return createServerChanChannel({ sendKey: value, ...shared });
    case "wecom":
      return createWeComChannel({ webhookUrl: value, ...shared });
    case "webhook":
      return createWebhookChannel({ url: value, ...shared });
  }
}

export function createNotifyChannelsFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: NotifyFetch,
): NotifyChannel[] {
  const channels: NotifyChannel[] = [];
  const barkBaseUrl = env["MEDIA_TRACK_PUSH_BARK_BASE_URL"]?.trim();
  const barkBasicAuth = env["MEDIA_TRACK_PUSH_BARK_BASIC_AUTH"]?.trim();
  for (const key of PUSH_CHANNEL_KEYS) {
    const value = env[pushEnvironment[key]];
    if (!value) continue;
    channels.push(createPushChannel(key, value, {
      ...(barkBaseUrl ? { barkBaseUrl } : {}),
      ...(barkBasicAuth ? { barkBasicAuth } : {}),
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    }));
  }
  return channels;
}

export interface NotifyDispatchResult {
  sent: number;
  failures: Array<{ channelId: string; notificationId: string; error: string }>;
}

export async function dispatchNotifications(input: {
  channels: NotifyChannel[];
  notifications: NotificationEvent[];
  /** Public base URL for the tap-through link (absent → no link, e.g. local dev);
   *  sourceLabel tags the source drive (set by the push layer when ≥2 drives);
   *  linkPath / posterPath enrich report-less pushes such as daily_digest. */
  opts?: {
    posterBaseUrl?: string;
    webBaseUrl?: string;
    sourceLabel?: string;
    linkPath?: string;
    posterPath?: string | null;
  };
}): Promise<NotifyDispatchResult> {
  let sent = 0;
  const failures: NotifyDispatchResult["failures"] = [];
  const webBase = input.opts?.webBaseUrl?.replace(/\/$/, "");
  const posterBase = (input.opts?.posterBaseUrl ?? TMDB_POSTER_BASE).replace(/\/$/, "");
  for (const notification of input.notifications) {
    // A report → the rich L2 message (poster + markdown + link); otherwise plain
    // {title, text} optionally enriched with a tap-through link + poster icon (e.g. daily_digest).
    const fallbackUrl = webBase && input.opts?.linkPath ? `${webBase}${input.opts.linkPath}` : undefined;
    const fallbackImage = input.opts?.posterPath ? `${posterBase}${input.opts.posterPath}` : undefined;
    const message: NotifyMessage = notification.report
      ? buildNotifyMessage(notification.report, input.opts)
      : {
          title: notification.title,
          text: notification.body,
          ...(fallbackUrl ? { url: fallbackUrl } : {}),
          ...(fallbackImage ? { imageUrl: fallbackImage } : {}),
        };
    let delivered = false;
    for (const channel of input.channels) {
      try {
        await channel.send(message);
        delivered = true;
      } catch (error) {
        failures.push({
          channelId: channel.id,
          notificationId: notification.id,
          error: failureReason(error),
        });
      }
    }
    if (delivered) {
      sent += 1;
    }
  }
  return { sent, failures };
}

type PushInput = {
  repository: { getSetting(key: string): Promise<string | null> };
  notification: NotificationEvent;
  overrideConfig?: Record<string, string>;
  fetchImpl?: NotifyFetch;
  sourceLabel?: string;
  /** Optional relative tap-through path for report-less pushes (e.g. "/notifications"). */
  linkPath?: string;
  /** Optional TMDB poster path for report-less pushes (e.g. single-show daily digest). */
  posterPath?: string | null;
  targets?: readonly PushChannelKey[];
  validate?: (key: PushChannelKey, value: string) => Promise<boolean>;
};

export async function resolvePushValue(repository: PushInput["repository"], key: PushChannelKey, override?: string) {
  return override?.trim() || (await repository.getSetting("push_" + key))?.trim() || process.env[pushEnvironment[key]]?.trim() || "";
}

/** Select before resolving *any* override, account, global or environment
 * value. An empty override means inherit, never "disable another channel". */
export async function sendPushNotificationDetails(input: PushInput): Promise<PushDelivery[]> {
  const selected = PUSH_CHANNEL_KEYS.filter(key => input.targets === undefined || input.targets.includes(key));
  const webBaseUrl = process.env.MEDIA_TRACK_PUBLIC_BASE_URL?.trim();
  const webBase = webBaseUrl?.replace(/\/$/, "");
  const fallbackUrl = webBase && input.linkPath ? `${webBase}${input.linkPath}` : undefined;
  const fallbackImage = input.posterPath ? `${TMDB_POSTER_BASE}${input.posterPath}` : undefined;
  const message: NotifyMessage = input.notification.report ? buildNotifyMessage(input.notification.report, {
    ...(webBaseUrl ? { webBaseUrl } : {}), ...(input.sourceLabel ? { sourceLabel: input.sourceLabel } : {}),
  }) : {
    title: input.notification.title,
    text: input.notification.body,
    ...(fallbackUrl ? { url: fallbackUrl } : {}),
    ...(fallbackImage ? { imageUrl: fallbackImage } : {}),
  };
  const shared = input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl };
  return Promise.all(selected.map(async key => {
    try {
      const value = await resolvePushValue(input.repository, key, input.overrideConfig?.[key]);
      if (!value) return { key, accepted: false, reason: "尚未配置该渠道" };
      if (input.validate && !await input.validate(key, value)) return { key, accepted: false, reason: "地址或凭据无效" };
      const barkBaseUrl = process.env.MEDIA_TRACK_PUSH_BARK_BASE_URL?.trim();
      const barkBasicAuth = process.env.MEDIA_TRACK_PUSH_BARK_BASIC_AUTH?.trim();
      const channel = createPushChannel(key, value, {
        ...(barkBaseUrl ? { barkBaseUrl } : {}),
        ...(barkBasicAuth ? { barkBasicAuth } : {}),
        ...(shared),
      });
      await channel.send(message);
      return { key, accepted: true };
    } catch (error) {
      return { key, accepted: false, reason: failureReason(error) };
    }
  }));
}

/** Background callers expect the IDs that accepted this notification.
 * dispatchNotifications.sent instead counts *notifications* with any success. */
export async function sendPushNotifications(input: PushInput): Promise<string[]> {
  const result = await sendPushNotificationDetails(input);
  return result.filter(row => row.accepted).map(row => row.key);
}
