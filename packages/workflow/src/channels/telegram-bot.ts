/**
 * Telegram Bot bidirectional Muse channel built on `grammy` (MIT) +
 * `@grammyjs/auto-retry` (MIT).
 *
 * Security & operational invariants (aligned with OpenClaw Telegram pattern):
 * 1. Private chats ONLY (`ctx.chat?.type === "private"`). Group/channel messages are silently ignored.
 * 2. Numeric `from.id` allowlist enforced BEFORE any command, callback, or LLM call.
 * 3. Unknown senders receive an 8-char unambiguous DM Pairing code (1h TTL, max 3 pending)
 *    approved inside Mediary Settings — NEVER triggering Muse or leaking library metadata.
 * 4. `client.fetch = globalThis.fetch` inherits Node `undici` `EnvHttpProxyAgent` configured in `instrumentation.ts`.
 * 5. `sensitiveLogs: false` prevents Bot Token leaks in error stacks.
 * 6. InlineKeyboard `callback_data` strictly <= 64 bytes (`mc:<id>:ok|no`, `pick:<tmdbId>:<mediaType>`).
 * 7. HTTP `409 Conflict` (dual poller) & `401 Unauthorized` halt immediately with clear diagnostic status.
 */

import { randomBytes } from "node:crypto";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, GrammyError, HttpError, InlineKeyboard, InputFile, type Context } from "grammy";
import type {
  ChannelConfirmCallbackInput,
  ChannelConfirmCallbackResult,
  ChannelMediaChoice,
  ChannelTurnInput,
  ChannelTurnReply,
} from "./types.js";

export const TELEGRAM_PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const TELEGRAM_PAIRING_CODE_LENGTH = 8;
export const TELEGRAM_PAIRING_TTL_MS = 60 * 60 * 1000;
export const TELEGRAM_PAIRING_MAX_PENDING = 3;
export const TELEGRAM_MAX_MESSAGE_LEN = 4096;

export interface TelegramPairingPendingEntry {
  code: string;
  userId: string;
  username?: string | undefined;
  firstName?: string | undefined;
  createdAt: string;
  expiresAt: string;
}

export type TelegramChannelRunState =
  | "running"
  | "stopped"
  | "conflict_409"
  | "auth_error"
  | "network_error";

export interface TelegramChannelStatusSnapshot {
  state: TelegramChannelRunState;
  botUsername?: string | undefined;
  lastPollAt?: string | undefined;
  lastError?: string | undefined;
}

export function normalizeTelegramApiRoot(raw?: string | null): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  let cleaned = trimmed.replace(/\/+$/, "").replace(/\/bot$/i, "").replace(/\/+$/, "");
  if (!cleaned) return undefined;
  try {
    const parsed = new URL(cleaned);
    // Strict HTTPS only — Bot Token is placed in the URL path (`/bot<token>/...`), so
    // cleartext HTTP or embedded credentials must never be accepted.
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return undefined;
    }
    cleaned = parsed.toString().replace(/\/+$/, "");
    return cleaned;
  } catch {
    return undefined;
  }
}

export function generateTelegramPairingCode(length = TELEGRAM_PAIRING_CODE_LENGTH): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += TELEGRAM_PAIRING_ALPHABET[bytes[i]! % TELEGRAM_PAIRING_ALPHABET.length]!;
  }
  return out;
}

export function pruneExpiredPairings(
  entries: readonly TelegramPairingPendingEntry[],
  nowMs = Date.now(),
): TelegramPairingPendingEntry[] {
  return entries.filter((entry) => {
    const exp = Date.parse(entry.expiresAt);
    return Number.isFinite(exp) && exp > nowMs;
  });
}

export function upsertTelegramPairingPending(params: {
  existing: readonly TelegramPairingPendingEntry[];
  userId: string;
  username?: string | undefined;
  firstName?: string | undefined;
  nowMs?: number | undefined;
}):
  | { status: "created"; entry: TelegramPairingPendingEntry; next: TelegramPairingPendingEntry[] }
  | { status: "existing"; entry: TelegramPairingPendingEntry; next: TelegramPairingPendingEntry[] }
  | { status: "full"; next: TelegramPairingPendingEntry[] } {
  const nowMs = params.nowMs ?? Date.now();
  const active = pruneExpiredPairings(params.existing, nowMs);
  const existing = active.find((e) => e.userId === params.userId);
  if (existing) {
    return { status: "existing", entry: existing, next: active };
  }
  if (active.length >= TELEGRAM_PAIRING_MAX_PENDING) {
    return { status: "full", next: active };
  }
  const usedCodes = new Set(active.map((e) => e.code));
  let code = generateTelegramPairingCode();
  for (let i = 0; i < 10 && usedCodes.has(code); i++) {
    code = generateTelegramPairingCode();
  }
  const entry: TelegramPairingPendingEntry = {
    code,
    userId: params.userId,
    ...(params.username ? { username: params.username } : {}),
    ...(params.firstName ? { firstName: params.firstName } : {}),
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + TELEGRAM_PAIRING_TTL_MS).toISOString(),
  };
  return { status: "created", entry, next: [...active, entry] };
}

export function escapeTelegramHtml(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Convert Muse Markdown reply into Telegram-safe HTML (`parse_mode: "HTML"`).
 * Handles fenced code blocks, inline code, headings, bold, italic, and safe http(s) links.
 */
export function markdownToTelegramHtml(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";

  const codeBlocks: string[] = [];
  let text = normalized.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (_m, code: string) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${escapeTelegramHtml(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const inlineCodes: string[] = [];
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${escapeTelegramHtml(code)}</code>`);
    return `\u0000INLINECODE_${idx}\u0000`;
  });

  // Escape HTML entities on remaining text before injecting safe tags
  text = escapeTelegramHtml(text);

  // Markdown headings -> bold line
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");

  // Links `[label](https://...)` (only http/https)
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    const safeUrl = url.replace(/"/g, "&quot;");
    return `<a href="${safeUrl}">${label}</a>`;
  });

  // Bold `**...**`
  text = text.replace(/\*\*([^\n*]+?)\*\*/g, "<b>$1</b>");

  // Italic `*...*` (avoid touching bullets like `* item`)
  text = text.replace(/(^|[\s(（])\*([^*\n]+?)\*(?=[\s.,!?;:）)]|$)/g, "$1<i>$2</i>");

  // Restore inline code and fenced blocks
  text = text.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_m, idx: string) => inlineCodes[Number(idx)] ?? "");
  text = text.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? "");

  return text;
}

/**
 * Split long markdown into paragraph-respecting chunks so each chunk's rendered HTML stays <= 4096 chars.
 */
export function chunkTelegramMarkdown(markdown: string, maxChunkLen = 3600): string[] {
  const clean = markdown.trim();
  if (!clean) return [];
  if (clean.length <= maxChunkLen) return [clean];

  const chunks: string[] = [];
  let remaining = clean;
  while (remaining.length > maxChunkLen) {
    let splitIdx = remaining.lastIndexOf("\n\n", maxChunkLen);
    if (splitIdx < Math.floor(maxChunkLen * 0.4)) {
      splitIdx = remaining.lastIndexOf("\n", maxChunkLen);
    }
    if (splitIdx < Math.floor(maxChunkLen * 0.4)) {
      splitIdx = maxChunkLen;
    }
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

export function buildConfirmationKeyboard(confirmId: string): InlineKeyboard {
  const safeId = confirmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
  return new InlineKeyboard()
    .text("✅ 确认执行", `mc:${safeId}:ok`)
    .text("暂不执行", `mc:${safeId}:no`);
}

export function buildChoicesKeyboard(choices: readonly ChannelMediaChoice[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const [idx, c] of choices.slice(0, 4).entries()) {
    const tag = c.inLibrary ? "片库已有" : "去获取";
    const label = `${c.title} (${c.year}) · ${tag}`.slice(0, 48);
    kb.text(label, `pick:${idx}:${c.tmdbId}:${c.mediaType}`).row();
  }
  return kb;
}

function formatActionLabel(action: string): string {
  switch (action) {
    case "acquire_movie":
      return "入库电影";
    case "acquire_series":
      return "全剧追更";
    case "replace_source":
      return "换源升级";
    case "fetch_subtitles":
      return "导入字幕";
    default:
      return "执行操作";
  }
}

export function sanitizeTelegramUserError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  const raw = err instanceof Error ? err.message : String(err ?? "");

  if (name === "TimeoutError" || /timeout|timed out|超时/i.test(raw)) {
    return "影伴响应超时，请稍后再试。";
  }
  if (name === "AbortError" || /aborted|已中断/i.test(raw)) {
    return "当前对话已中断，请重新发送。";
  }
  if (/\b(?:401|403)\b|api[_\s-]?key|unauthorized|invalid.*key|鉴权|未配置/i.test(raw)) {
    return "模型服务鉴权失败或未配置，请先在巡影设置页检查 AI 模型配置。";
  }
  if (/\b429\b|rate[_\s-]?limit|quota|too many requests|限流|配额|余额不足/i.test(raw)) {
    return "当前模型请求较频繁或配额不足，请稍后再试。";
  }
  if (/\b(?:500|502|503|504)\b|overloaded|fetch failed|econnrefused|enotfound|etimedout|network|服务暂时/i.test(raw)) {
    return "模型服务或网络暂时波动，请稍后再试。";
  }
  return "影伴暂时遇到内部异常，请稍后再试；如持续出现请查看巡影运行日志。";
}

function redactErrorForLog(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<redacted>")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-<redacted>")
    .slice(0, 300);
}

export interface TelegramMuseBotOptions {
  token: string;
  /** Account ID owning this bot instance, used to isolate inbound message dedup keys across accounts. */
  accountId?: string | undefined;
  apiRoot?: string | undefined;
  /** Defaults to `globalThis.fetch` so Node undici `EnvHttpProxyAgent` is honored. */
  fetchImpl?: typeof fetch | undefined;
  getAllowFrom: () => Promise<string[]>;
  getPendingPairings: () => Promise<TelegramPairingPendingEntry[]>;
  savePendingPairings: (entries: TelegramPairingPendingEntry[]) => Promise<void>;
  /** Optional atomic CAS pairing upsert (preferred over read-modify-write savePendingPairings). */
  upsertPendingPairing?:
    | ((params: {
        userId: string;
        username?: string | undefined;
        firstName?: string | undefined;
      }) => Promise<
        | { status: "created"; entry: TelegramPairingPendingEntry }
        | { status: "existing"; entry: TelegramPairingPendingEntry }
        | { status: "full" }
      >)
    | undefined;
  onUserTurn: (input: ChannelTurnInput) => Promise<ChannelTurnReply>;
  onConfirmAction: (input: ChannelConfirmCallbackInput) => Promise<ChannelConfirmCallbackResult>;
  onQueueCommand: () => Promise<string>;
  onCancelPending: (externalUserId: string) => Promise<string>;
  onStatusChange?: ((snapshot: TelegramChannelStatusSnapshot) => Promise<void> | void) | undefined;
  resolvePosterBuffer?: ((posterPath: string) => Promise<Buffer | null>) | undefined;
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

export class TelegramMuseBot {
  readonly bot: Bot;
  private readonly opts: TelegramMuseBotOptions;
  private readonly activeTypingTimers = new Set<ReturnType<typeof setInterval>>();
  private stopController = new AbortController();
  private loopPromise: Promise<void> | null = null;
  private loopActive = false;
  private botUsername: string | undefined;
  private stopping = false;

  constructor(opts: TelegramMuseBotOptions) {
    this.opts = opts;
    const normalizedRoot = normalizeTelegramApiRoot(opts.apiRoot);
    const baseFetch = opts.fetchImpl ?? globalThis.fetch;
    const fetchFn: typeof fetch = (input, init) =>
      baseFetch(input, { ...(init ?? {}), redirect: "error" });

    this.bot = new Bot(opts.token.trim(), {
      client: {
        ...(normalizedRoot ? { apiRoot: normalizedRoot } : {}),
        fetch: fetchFn as unknown as typeof fetch,
        baseFetchConfig: { duplex: "half", redirect: "error" } as Record<string, unknown>,
        sensitiveLogs: false,
      },
    });

    this.bot.api.config.use(
      autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 15, rethrowHttpErrors: true }),
    );
    this.wireHandlers();
  }

  private buildExternalMessageId(
    kind: "msg" | "cb",
    chatId: number | string | undefined,
    rawId: number | string,
  ): string {
    const acctPart = this.opts.accountId?.trim() ? `acct_${this.opts.accountId.trim()}_` : "";
    const chatPart = chatId !== undefined ? `chat_${String(chatId)}_` : "";
    return `${acctPart}${chatPart}${kind}_${String(rawId)}`;
  }

  private async emitStatus(snapshot: TelegramChannelStatusSnapshot): Promise<void> {
    try {
      await this.opts.onStatusChange?.(snapshot);
    } catch {
      // Status persistence failure must never crash the bot loop
    }
  }

  private async sendHtmlChunk(
    chatId: number | string,
    mdChunk: string,
    replyMarkup?: InlineKeyboard,
  ): Promise<void> {
    const html = markdownToTelegramHtml(mdChunk);
    if (html.length > TELEGRAM_MAX_MESSAGE_LEN) {
      // HTML escaping expanded past Telegram's raw payload limit — send clean plain text
      // without entity parsing so no content is silently dropped by slicing escaped entities.
      await this.bot.api.sendMessage(chatId, mdChunk.slice(0, TELEGRAM_MAX_MESSAGE_LEN) || "（已完成）", {
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
      return;
    }
    try {
      await this.bot.api.sendMessage(chatId, html || "（已完成）", {
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (err) {
      // Telegram rejects malformed HTML with `can't parse entities` — fallback cleanly to plain text
      const desc = err instanceof GrammyError ? err.description : String(err);
      if (/can't parse entities|parse/i.test(desc)) {
        await this.bot.api.sendMessage(chatId, mdChunk.slice(0, TELEGRAM_MAX_MESSAGE_LEN) || "（已完成）", {
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        return;
      }
      throw err;
    }
  }

  private async deliverReply(chatId: number | string, reply: ChannelTurnReply): Promise<void> {
    if (reply.deduplicated) return;

    const chunks = chunkTelegramMarkdown(reply.text);
    const hasChoicesOnly = !reply.pendingConfirmation && Boolean(reply.choices && reply.choices.length > 0);
    const choicesKb = hasChoicesOnly && reply.choices ? buildChoicesKeyboard(reply.choices) : undefined;

    if (chunks.length > 0) {
      for (let i = 0; i < chunks.length; i++) {
        const isLast = i === chunks.length - 1;
        await this.sendHtmlChunk(chatId, chunks[i]!, isLast ? choicesKb : undefined);
      }
    } else if (choicesKb) {
      await this.sendHtmlChunk(chatId, "为你挑了几部候选影片，点下方按钮直接选定：", choicesKb);
    }

    if (reply.pendingConfirmation) {
      const pc = reply.pendingConfirmation;
      const kb = buildConfirmationKeyboard(pc.confirmId);
      const actionLabel = formatActionLabel(pc.action);
      const captionLines = [
        `<b>${escapeTelegramHtml(actionLabel)} · 《${escapeTelegramHtml(pc.title)}》${pc.year ? ` (${pc.year})` : ""}</b>`,
        pc.reason ? escapeTelegramHtml(pc.reason) : "确认后将立即加入后台任务队列。",
      ];
      const captionHtml = captionLines.join("\n").slice(0, 1020);

      let sentPhoto = false;
      if (pc.posterPath && this.opts.resolvePosterBuffer) {
        try {
          const buf = await this.opts.resolvePosterBuffer(pc.posterPath);
          if (buf && buf.length > 0) {
            await this.bot.api.sendPhoto(chatId, new InputFile(buf, "poster.jpg"), {
              caption: captionHtml,
              parse_mode: "HTML",
              reply_markup: kb,
            });
            sentPhoto = true;
          }
        } catch {
          sentPhoto = false;
        }
      }

      if (!sentPhoto) {
        await this.bot.api.sendMessage(chatId, captionHtml, {
          parse_mode: "HTML",
          reply_markup: kb,
        });
      }
    }
  }

  private startTypingLoop(chatId: number): () => void {
    const ping = () => {
      void this.bot.api.sendChatAction(chatId, "typing").catch(() => undefined);
    };
    ping();
    const timer = setInterval(ping, 4_000);
    this.activeTypingTimers.add(timer);
    return () => {
      clearInterval(timer);
      this.activeTypingTimers.delete(timer);
    };
  }

  private wireHandlers(): void {
    // Layer 1 Security Guard: Private-chat ONLY + numeric userId allowlist + 8-char DM Pairing
    this.bot.use(async (ctx: Context, next) => {
      const chatType = ctx.chat?.type;
      if (chatType !== "private") {
        // Silently ignore groups, supergroups, channels
        return;
      }

      const senderId = typeof ctx.from?.id === "number" ? String(ctx.from.id) : "";
      if (!senderId || !/^\d+$/.test(senderId)) {
        return;
      }

      const allowList = await this.opts.getAllowFrom();
      if (allowList.includes(senderId)) {
        await next();
        return;
      }

      // Unauthorized sender — NEVER call Muse or reveal library state!
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({ text: "此影伴仅限主人使用，请先在巡影设置页完成配对。" }).catch(() => undefined);
        return;
      }

      let result:
        | { status: "created"; entry: TelegramPairingPendingEntry }
        | { status: "existing"; entry: TelegramPairingPendingEntry }
        | { status: "full" };
      if (this.opts.upsertPendingPairing) {
        result = await this.opts.upsertPendingPairing({
          userId: senderId,
          username: ctx.from?.username,
          firstName: ctx.from?.first_name,
        });
      } else {
        const pending = await this.opts.getPendingPairings();
        const local = upsertTelegramPairingPending({
          existing: pending,
          userId: senderId,
          username: ctx.from?.username,
          firstName: ctx.from?.first_name,
        });
        if (local.next !== pending) {
          await this.opts.savePendingPairings(local.next);
        }
        result = local;
      }

      if (result.status === "created") {
        const msg = [
          "此影伴已开启主人专属保护。",
          `请打开巡影「设置 → AI 与服务 → 影伴远程通道 → Telegram」点击批准配对码：<code>${result.entry.code}</code>`,
          `你的数字 ID：<code>${escapeTelegramHtml(senderId)}</code>（1 小时内有效）。`,
        ].join("\n");
        await ctx.reply(msg, { parse_mode: "HTML" }).catch(() => undefined);
      }
      // If `existing` or `full`, stay silent to prevent flooding/spam.
    });

    // Built-in zero-token commands
    this.bot.command("start", async (ctx) => {
      await ctx.reply(
        [
          "<b>影伴（Muse）已连线 🎬</b>",
          "",
          "你可以直接像发微信一样告诉我：",
          "• 「帮我找一部今晚适合看的科幻片」",
          "• 「把《沙丘2》加入片库」",
          "• 「给《繁花》补中文字幕」",
          "",
          "快捷命令：/queue 查看后台获取进度 · /cancel 取消待确认操作 · /help 查看说明",
        ].join("\n"),
        { parse_mode: "HTML" },
      );
    });

    this.bot.command("help", async (ctx) => {
      await ctx.reply(
        [
          "<b>影伴快捷指南</b>",
          "• 直接发文字即可找片、查片库、追更或补字幕",
          "• 涉及入库、换源或下载字幕时，我会发出确认按钮，点「确认执行」后才会真正执行",
          "• /queue — 直接查看当前后台找片队列（不消耗大模型额度）",
          "• /cancel — 取消当前未确认的操作",
        ].join("\n"),
        { parse_mode: "HTML" },
      );
    });

    this.bot.command("queue", async (ctx) => {
      const summary = await this.opts.onQueueCommand();
      await this.sendHtmlChunk(ctx.chat.id, summary);
    });

    this.bot.command("cancel", async (ctx) => {
      const senderId = String(ctx.from!.id);
      const msg = await this.opts.onCancelPending(senderId);
      await ctx.reply(msg);
    });

    // Inline confirmation buttons: `mc:<confirmId>:ok|no`
    this.bot.callbackQuery(/^mc:([a-zA-Z0-9_-]{4,24}):(ok|no)$/, async (ctx) => {
      const match = ctx.match;
      const confirmId = match[1]!;
      const decision = match[2] as "ok" | "no";
      const senderId = String(ctx.from.id);

      // Answer Telegram callback query IMMEDIATELY (well under Telegram's 10s limit)
      // before running potentially slow actions like `fetch_subtitles` or `acquire_series`.
      await ctx
        .answerCallbackQuery({
          text: decision === "ok" ? "收到确认，正在处理…" : "正在取消…",
        })
        .catch(() => undefined);

      let res: ChannelConfirmCallbackResult;
      try {
        res = await this.opts.onConfirmAction({
          confirmId,
          decision,
          externalUserId: senderId,
        });
      } catch (err) {
        // Log detail server-side ONLY — never expose raw downstream error strings to chat users.
        console.warn(
          "[telegram-bot] confirmation action failed:",
          err instanceof Error ? err.message : String(err),
        );
        // Keep confirmation buttons intact so user can retry after transient failure!
        if (ctx.chat) {
          await this.sendHtmlChunk(ctx.chat.id, "操作暂时失败，可重新点击上方按钮重试。").catch(() => undefined);
        }
        return;
      }

      // Clear buttons ONLY once the confirmation result contract reports a terminal outcome.
      // Retryable failures (`ok === false && !expired && !alreadyConsumed`) preserve the buttons!
      const isTerminal = res.ok || Boolean(res.expired) || Boolean(res.alreadyConsumed);
      if (isTerminal) {
        await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
      }

      if (!res.alreadyConsumed && ctx.chat) {
        await this.sendHtmlChunk(ctx.chat.id, res.message);
      }
    });

    // Choice card quick-pick buttons: `pick:<idx>:<tmdbId>:<mediaType>` (backward-compatible with `pick:<tmdbId>:<mediaType>`)
    this.bot.callbackQuery(/^pick:(?:(\d+):)?(\d+):(movie|tv)$/, async (ctx) => {
      const idxRaw = ctx.match[1];
      const index = idxRaw !== undefined ? Number(idxRaw) : undefined;
      const tmdbId = Number(ctx.match[2]);
      const mediaType = ctx.match[3] as "movie" | "tv";
      const senderId = String(ctx.from.id);
      await ctx.answerCallbackQuery({ text: "收到，影伴正在为你处理…" }).catch(() => undefined);
      await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
      if (!ctx.chat) return;

      const stopTyping = this.startTypingLoop(ctx.chat.id);
      try {
        const reply = await this.opts.onUserTurn({
          channel: "telegram",
          externalUserId: senderId,
          externalMessageId: this.buildExternalMessageId("cb", ctx.chat.id, ctx.callbackQuery.id),
          text: `我选定了刚推荐的这部${mediaType === "movie" ? "电影" : "剧集"}（编号 ${tmdbId}），请帮我确认当前片库状态或准备入库确认。`,
          selectedChoice: {
            ...(index !== undefined && Number.isInteger(index) ? { index } : {}),
            tmdbId,
            mediaType,
          },
        });
        await this.deliverReply(ctx.chat.id, reply);
      } catch (err) {
        console.warn("[telegram-bot] choice turn failed:", redactErrorForLog(err));
        if (!this.stopping && !this.stopController.signal.aborted) {
          await this.sendHtmlChunk(ctx.chat.id, `抱歉，${sanitizeTelegramUserError(err)}`).catch(() => undefined);
        }
      } finally {
        stopTyping();
      }
    });

    // Fallback for stale/unknown callback buttons
    this.bot.on("callback_query:data", async (ctx) => {
      await ctx.answerCallbackQuery({ text: "该操作已过期，请重新向影伴发起" }).catch(() => undefined);
    });

    // Private text messages -> Headless Muse Turn
    this.bot.on("message:text", async (ctx) => {
      const text = ctx.message.text.trim();
      if (!text || text.startsWith("/")) return;
      const senderId = String(ctx.from.id);
      const stopTyping = this.startTypingLoop(ctx.chat.id);
      try {
        const reply = await this.opts.onUserTurn({
          channel: "telegram",
          externalUserId: senderId,
          externalMessageId: this.buildExternalMessageId("msg", ctx.chat.id, ctx.message.message_id),
          text,
        });
        await this.deliverReply(ctx.chat.id, reply);
      } catch (err) {
        console.warn("[telegram-bot] message turn failed:", redactErrorForLog(err));
        if (!this.stopping && !this.stopController.signal.aborted) {
          await ctx.reply(`抱歉，${sanitizeTelegramUserError(err)}`).catch(() => undefined);
        }
      } finally {
        stopTyping();
      }
    });

    this.bot.catch((err) => {
      if (err.error instanceof GrammyError) {
        console.warn(`[telegram-bot] GrammyError ${err.error.error_code}: ${err.error.description}`);
      } else if (err.error instanceof HttpError) {
        console.warn(`[telegram-bot] HttpError: ${err.error.message}`);
      } else {
        console.warn("[telegram-bot] Handler error:", err.error instanceof Error ? err.error.message : String(err.error));
      }
    });
  }

  /** Verify Bot Token via `getMe()` without starting long-polling. */
  async validateBotToken(): Promise<{ ok: true; username: string; id: number } | { ok: false; error: string }> {
    try {
      const me = await this.bot.api.getMe();
      this.botUsername = me.username ?? undefined;
      return { ok: true, username: me.username ?? "", id: me.id };
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 401) {
        return { ok: false, error: "Bot Token 无效或已被撤销（HTTP 401）" };
      }
      return {
        ok: false,
        error: `无法连接 Telegram 接口：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /** Send a test message to an authorized Telegram numeric user ID. */
  async sendTestMessage(chatId: string, text?: string): Promise<void> {
    const body = text?.trim() || "🎬 巡影测试消息：你的 Telegram 影伴已连通，可以直接发片名聊天或审批入库。";
    await this.sendHtmlChunk(chatId, body);
  }

  /** Start long-polling in the background with 409/401 fail-fast and network backoff. */
  start(): void {
    if (this.loopActive || this.loopPromise) return;
    this.stopping = false;
    if (this.stopController.signal.aborted) {
      this.stopController = new AbortController();
    }
    this.loopActive = true;
    const p = this.runPollingLoop().finally(() => {
      this.loopActive = false;
      if (this.loopPromise === p) {
        this.loopPromise = null;
      }
    });
    this.loopPromise = p;
  }

  private async runPollingLoop(): Promise<void> {
    const backoffMs = [5_000, 15_000, 30_000];
    let attempt = 0;

    while (!this.stopping && !this.stopController.signal.aborted) {
      try {
        await this.bot.start({
          drop_pending_updates: false,
          allowed_updates: ["message", "callback_query"],
          onStart: (botInfo) => {
            attempt = 0;
            this.botUsername = botInfo.username;
            void this.emitStatus({
              state: "running",
              botUsername: botInfo.username,
              lastPollAt: new Date().toISOString(),
            });
          },
        });
        // `bot.start()` resolves cleanly when `stop()` is called
        break;
      } catch (err) {
        if (this.stopping || this.stopController.signal.aborted) break;

        if (err instanceof GrammyError) {
          if (err.error_code === 409) {
            await this.emitStatus({
              state: "conflict_409",
              botUsername: this.botUsername,
              lastError:
                "检测到另一台设备或进程正在使用同一个 Telegram Bot Token，本实例已自动暂停以避免冲突。",
            });
            break;
          }
          if (err.error_code === 401) {
            await this.emitStatus({
              state: "auth_error",
              botUsername: this.botUsername,
              lastError: "Bot Token 无效或已被撤销，请重新核对 Token。",
            });
            break;
          }
        }

        const waitMs = backoffMs[Math.min(attempt, backoffMs.length - 1)]!;
        attempt += 1;
        await this.emitStatus({
          state: "network_error",
          botUsername: this.botUsername,
          lastError: `Telegram 连接波动，将在 ${Math.round(waitMs / 1000)} 秒后重试：${
            err instanceof Error ? err.message : String(err)
          }`,
        });
        await sleepAbortable(waitMs, this.stopController.signal);
      }
    }

    if (this.stopping) {
      await this.emitStatus({
        state: "stopped",
        botUsername: this.botUsername,
      });
    }
  }

  /** Whether the long-polling runner loop is still active (cleared automatically on natural or terminal exit). */
  isActive(): boolean {
    return this.loopActive;
  }

  /** Gracefully stop long-polling and wait for the runner loop to exit cleanly. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.stopController.abort();
    for (const timer of this.activeTypingTimers) {
      clearInterval(timer);
    }
    this.activeTypingTimers.clear();
    try {
      await this.bot.stop();
    } catch {
      // Ignore if bot was never fully initialized
    }
    const p = this.loopPromise;
    if (p) {
      await p.catch(() => undefined);
    }
  }
}
