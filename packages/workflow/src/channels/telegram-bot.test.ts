import { describe, expect, it, vi } from "vitest";
import {
  TELEGRAM_PAIRING_ALPHABET,
  TelegramMuseBot,
  buildChoicesKeyboard,
  buildConfirmationKeyboard,
  chunkTelegramMarkdown,
  generateTelegramPairingCode,
  markdownToTelegramHtml,
  normalizeTelegramApiRoot,
  sanitizeTelegramUserError,
  upsertTelegramPairingPending,
  type TelegramChannelStatusSnapshot,
  type TelegramPairingPendingEntry,
} from "./telegram-bot.js";

function telegramOk(result: unknown): Response {
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function telegramErr(errorCode: number, description: string): Response {
  return new Response(JSON.stringify({ ok: false, error_code: errorCode, description }), {
    status: errorCode >= 400 ? errorCode : 400,
    headers: { "Content-Type": "application/json" },
  });
}

describe("telegram-bot pure helpers", () => {
  it("generates 8-char unambiguous pairing codes with zero 0/O/1/I characters and enforces 3-pending cap", () => {
    for (let i = 0; i < 30; i++) {
      const code = generateTelegramPairingCode();
      expect(code).toHaveLength(8);
      for (const ch of code) {
        expect(TELEGRAM_PAIRING_ALPHABET).toContain(ch);
      }
      expect(code).not.toMatch(/[0O1I]/);
    }

    let entries: TelegramPairingPendingEntry[] = [];
    const r1 = upsertTelegramPairingPending({ existing: entries, userId: "1001", username: "u1" });
    expect(r1.status).toBe("created");
    if (r1.status !== "created") throw new Error("expected created");
    entries = r1.next;

    // Same user re-pinging reuses existing code instead of creating a duplicate
    const r1Repeat = upsertTelegramPairingPending({ existing: entries, userId: "1001" });
    expect(r1Repeat.status).toBe("existing");
    if (r1Repeat.status !== "existing") throw new Error("expected existing");
    expect(r1Repeat.entry.code).toBe(r1.entry.code);

    const r2 = upsertTelegramPairingPending({ existing: entries, userId: "1002" });
    entries = r2.next;
    const r3 = upsertTelegramPairingPending({ existing: entries, userId: "1003" });
    entries = r3.next;
    expect(entries).toHaveLength(3);

    // 4th distinct stranger hits max-3 cap cleanly
    const r4 = upsertTelegramPairingPending({ existing: entries, userId: "1004" });
    expect(r4.status).toBe("full");
    expect(r4.next).toHaveLength(3);
  });

  it("converts markdown to safe Telegram HTML, blocks javascript: URLs, and chunks > 4096 chars", () => {
    const html = markdownToTelegramHtml(
      "### 今晚推荐\n**《银翼杀手 2049》** <script>alert(1)</script> & `4K`\n[详情](https://example.com/a) [坏链接](javascript:alert(1))",
    );
    expect(html).toContain("<b>今晚推荐</b>");
    expect(html).toContain("<b>《银翼杀手 2049》</b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; <code>4K</code>");
    expect(html).toContain('<a href="https://example.com/a">详情</a>');
    expect(html).not.toContain('href="javascript:');

    const longText = Array.from({ length: 220 }, (_, i) => `第 ${i + 1} 行电影简介：这是一段较长的中文片单推荐文案。`).join("\n\n");
    const chunks = chunkTelegramMarkdown(longText);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(markdownToTelegramHtml(c).length).toBeLessThanOrEqual(4096);
    }
  });

  it("normalizes Telegram apiRoot (HTTPS only) and keeps all InlineKeyboard callback_data <= 64 bytes", () => {
    expect(normalizeTelegramApiRoot("https://tg.example.com/bot/")).toBe("https://tg.example.com");
    expect(normalizeTelegramApiRoot("http://tg.example.com/bot/")).toBeUndefined();
    expect(normalizeTelegramApiRoot("https://user:pass@tg.example.com")).toBeUndefined();
    expect(normalizeTelegramApiRoot("ftp://bad.example.com")).toBeUndefined();

    const confirmKb = buildConfirmationKeyboard("ab12cd34");
    for (const row of confirmKb.inline_keyboard) {
      for (const btn of row) {
        if ("callback_data" in btn) {
          expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
        }
      }
    }

    const choicesKb = buildChoicesKeyboard([
      {
        tmdbId: 335984,
        mediaType: "movie",
        title: "银翼杀手 2049",
        year: 2017,
        posterPath: null,
        subtitle: "科幻经典",
        meta: "2017",
        inLibrary: false,
      },
    ]);
    const cbBtn = choicesKb.inline_keyboard[0]![0]!;
    expect("callback_data" in cbBtn && cbBtn.callback_data).toBe("pick:0:335984:movie");
  });
});

describe("TelegramMuseBot runtime security & lifecycle", () => {
  it("blocks strangers with 8-char DM pairing (zero Muse calls), silently ignores group chats, and serves approved owner", async () => {
    const allowFrom: string[] = [];
    let pending: TelegramPairingPendingEntry[] = [];
    const sentMessages: Array<{ chat_id: number; text: string; reply_markup?: unknown }> = [];
    const onUserTurn = vi.fn().mockResolvedValue({
      text: "为你找到 **《沙丘2》**，确认后立刻入库。",
      pendingConfirmation: {
        confirmId: "cf8899aa",
        action: "acquire_movie" as const,
        tmdbId: 693134,
        mediaType: "movie" as const,
        title: "沙丘2",
        year: 2024,
        reason: "搜索高清版并入库",
      },
    });
    const onConfirmAction = vi.fn().mockResolvedValue({ ok: true, message: "已入队《沙丘2》" });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = url.slice(url.lastIndexOf("/") + 1);
      const payload = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (method === "getMe") {
        return telegramOk({ id: 999, is_bot: true, first_name: "Mediary", username: "mediary_test_bot" });
      }
      if (method === "sendMessage") {
        sentMessages.push(payload as { chat_id: number; text: string; reply_markup?: unknown });
        return telegramOk({ message_id: sentMessages.length, chat: { id: payload.chat_id, type: "private" }, date: 1 });
      }
      if (method === "sendChatAction" || method === "answerCallbackQuery" || method === "editMessageReplyMarkup") {
        return telegramOk(true);
      }
      return telegramOk(true);
    };

    const bot = new TelegramMuseBot({
      token: "123456:TEST_TOKEN",
      fetchImpl: mockFetch,
      getAllowFrom: async () => allowFrom,
      getPendingPairings: async () => pending,
      savePendingPairings: async (entries) => {
        pending = entries;
      },
      onUserTurn,
      onConfirmAction,
      onQueueCommand: async () => "队列空闲",
      onCancelPending: async () => "已取消",
    });

    await bot.bot.init();

    // 1. Group chat message -> silently ignored (no reply, no pairing, no LLM!)
    await bot.bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        date: 1700000000,
        chat: { id: -10012345, type: "supergroup", title: "Movie Group" },
        from: { id: 555001, is_bot: false, first_name: "GroupUser" },
        text: "帮我查片库",
      },
    });
    expect(onUserTurn).not.toHaveBeenCalled();
    expect(pending).toHaveLength(0);
    expect(sentMessages).toHaveLength(0);

    // 2. Stranger private DM -> generates pairing code, replies once, NEVER calls Muse!
    await bot.bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        date: 1700000001,
        chat: { id: 777001, type: "private", first_name: "Owner" },
        from: { id: 777001, is_bot: false, first_name: "Owner", username: "owner_tg" },
        text: "你好",
      },
    });
    expect(onUserTurn).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.userId).toBe("777001");
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]!.text).toContain(pending[0]!.code);

    // 3. Approve owner -> now private DM calls Muse and sends InlineKeyboard confirmation!
    allowFrom.push("777001");
    await bot.bot.handleUpdate({
      update_id: 3,
      message: {
        message_id: 12,
        date: 1700000002,
        chat: { id: 777001, type: "private", first_name: "Owner" },
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        text: "把沙丘2加入片库",
      },
    });
    expect(onUserTurn).toHaveBeenCalledTimes(1);
    const confirmCardMsg = sentMessages.find((m) => Boolean(m.reply_markup));
    expect(confirmCardMsg).toBeDefined();
    expect(JSON.stringify(confirmCardMsg!.reply_markup)).toContain("mc:cf8899aa:ok");

    // 4. InlineKeyboard button click invokes onConfirmAction
    await bot.bot.handleUpdate({
      update_id: 4,
      callback_query: {
        id: "cb_100",
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        chat_instance: "inst_1",
        data: "mc:cf8899aa:ok",
        message: {
          message_id: 2,
          date: 1700000003,
          chat: { id: 777001, type: "private", first_name: "Owner" },
          text: "确认",
        },
      },
    });
    expect(onConfirmAction).toHaveBeenCalledWith({
      confirmId: "cf8899aa",
      decision: "ok",
      externalUserId: "777001",
    });

    // 5. Expired callback button MUST still send a user-visible expiry message (NOT silently swallowed!)
    const msgCountBeforeExpired = sentMessages.length;
    onConfirmAction.mockResolvedValueOnce({
      ok: false,
      expired: true,
      alreadyConsumed: false,
      message: "这条确认请求已超过 15 分钟有效期，请重新告诉我。",
    });
    await bot.bot.handleUpdate({
      update_id: 5,
      callback_query: {
        id: "cb_101",
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        chat_instance: "inst_1",
        data: "mc:expired99:ok",
        message: {
          message_id: 3,
          date: 1700000004,
          chat: { id: 777001, type: "private", first_name: "Owner" },
          text: "旧确认",
        },
      },
    });
    expect(sentMessages.length).toBe(msgCountBeforeExpired + 1);
    expect(sentMessages.at(-1)!.text).toContain("15 分钟有效期");
  });

  it("halts cleanly without retry on HTTP 409 Conflict and records conflict_409 status", async () => {
    const statuses: TelegramChannelStatusSnapshot[] = [];
    let getUpdatesCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      const method = url.slice(url.lastIndexOf("/") + 1);
      if (method === "getMe") {
        return telegramOk({ id: 999, is_bot: true, first_name: "Mediary", username: "conflict_bot" });
      }
      if (method === "deleteWebhook") {
        return telegramOk(true);
      }
      if (method === "getUpdates") {
        getUpdatesCalls += 1;
        return telegramErr(409, "Conflict: terminated by other getUpdates request");
      }
      return telegramOk(true);
    };

    const bot = new TelegramMuseBot({
      token: "123456:CONFLICT_TOKEN",
      fetchImpl: mockFetch,
      getAllowFrom: async () => [],
      getPendingPairings: async () => [],
      savePendingPairings: async () => undefined,
      onUserTurn: async () => ({ text: "" }),
      onConfirmAction: async () => ({ ok: false, message: "" }),
      onQueueCommand: async () => "",
      onCancelPending: async () => "",
      onStatusChange: (snap) => {
        statuses.push(snap);
      },
    });

    bot.start();
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === "conflict_409")).toBe(true);
    });
    expect(getUpdatesCalls).toBe(1);
    const conflictSnap = statuses.find((s) => s.state === "conflict_409")!;
    expect(conflictSnap.lastError).toContain("另一台设备或进程");
    await bot.stop();
  });

  it("isolates externalMessageId by accountId + chatId and sanitizes raw stack/JSON errors before replying", async () => {
    const sentMessages: Array<{ chat_id: number; text: string }> = [];
    const seenExternalIds: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = url.slice(url.lastIndexOf("/") + 1);
      const payload = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (method === "getMe") {
        return telegramOk({ id: 999, is_bot: true, first_name: "Mediary", username: "iso_bot" });
      }
      if (method === "sendMessage") {
        sentMessages.push(payload as { chat_id: number; text: string });
        return telegramOk({ message_id: sentMessages.length, chat: { id: payload.chat_id, type: "private" }, date: 1 });
      }
      return telegramOk(true);
    };

    const makeBot = (accountId: string, onUserTurn: TelegramMuseBot["bot"] extends never ? never : (input: { externalMessageId: string }) => Promise<{ text: string }>) =>
      new TelegramMuseBot({
        token: "123456:ISO_TOKEN",
        accountId,
        fetchImpl: mockFetch,
        getAllowFrom: async () => ["777001", "888002"],
        getPendingPairings: async () => [],
        savePendingPairings: async () => undefined,
        onUserTurn: async (inp) => {
          seenExternalIds.push(inp.externalMessageId);
          return onUserTurn(inp);
        },
        onConfirmAction: async () => ({ ok: true, message: "ok" }),
        onQueueCommand: async () => "ok",
        onCancelPending: async () => "ok",
      });

    const botA = makeBot("acct_alpha", async () => ({ text: "ok" }));
    const botB = makeBot("acct_beta", async () => {
      throw new Error('{"error":{"code":"SQLITE_BUSY","secret":"sk-secret123456"}}\n    at Query.run (/app/internal/db.ts:99:5)');
    });
    await botA.bot.init();
    await botB.bot.init();

    // Same message_id=42 in two different chats under acct_alpha -> distinct externalMessageIds
    await botA.bot.handleUpdate({
      update_id: 10,
      message: {
        message_id: 42,
        date: 1700000010,
        chat: { id: 777001, type: "private", first_name: "U1" },
        from: { id: 777001, is_bot: false, first_name: "U1" },
        text: "查片库",
      },
    });
    await botA.bot.handleUpdate({
      update_id: 11,
      message: {
        message_id: 42,
        date: 1700000011,
        chat: { id: 888002, type: "private", first_name: "U2" },
        from: { id: 888002, is_bot: false, first_name: "U2" },
        text: "查片库",
      },
    });
    // Same message_id=42 and same chat=777001 under acct_beta -> also distinct, and raw JSON/stack MUST NOT leak!
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await botB.bot.handleUpdate({
      update_id: 12,
      message: {
        message_id: 42,
        date: 1700000012,
        chat: { id: 777001, type: "private", first_name: "U1" },
        from: { id: 777001, is_bot: false, first_name: "U1" },
        text: "触发内部报错",
      },
    });
    warnSpy.mockRestore();

    expect(seenExternalIds).toEqual([
      "acct_acct_alpha_chat_777001_msg_42",
      "acct_acct_alpha_chat_888002_msg_42",
      "acct_acct_beta_chat_777001_msg_42",
    ]);
    expect(new Set(seenExternalIds).size).toBe(3);

    const errReply = sentMessages.at(-1)?.text ?? "";
    expect(errReply).toContain("内部异常");
    expect(errReply).not.toContain("SQLITE_BUSY");
    expect(errReply).not.toContain("sk-secret");
    expect(errReply).not.toContain("/app/internal");
    expect(errReply).not.toContain("{");

    // Verify helper covers timeout / auth / rate-limit cleanly
    expect(sanitizeTelegramUserError(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toContain("超时");
    expect(sanitizeTelegramUserError(new Error("HTTP 401 Unauthorized"))).toContain("鉴权");
    expect(sanitizeTelegramUserError(new Error("HTTP 429 rate limit exceeded"))).toContain("频繁");
  });
});
