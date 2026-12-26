import { describe, expect, it, vi } from "vitest";
import {
  WEIXIN_ILINK_APP_ID,
  WEIXIN_MESSAGE_TYPE_USER,
  WeixinIlinkClient,
  WeixinMuseBot,
  filterMarkdownForWeixin,
  isAllowedWeixinRedirectHost,
  parseWeixinApiJson,
  pollWeixinQrStatus,
  startWeixinQrLogin,
  type WeixinChannelStatusSnapshot,
} from "./wechat-ilink.js";

function jsonRes(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("wechat-ilink protocol invariants", () => {
  it("quotes 18-digit int64 message_id / msg_id / svr_id / seq before JSON.parse", () => {
    const raw =
      '{"ret":0,"msgs":[{"message_id":7384920192837465199,"seq":900719925474099311,"from_user_id":"wx_owner"}]}';
    const parsed = parseWeixinApiJson<{
      msgs: Array<{ message_id: string; seq: string; from_user_id: string }>;
    }>(raw);
    expect(parsed.msgs[0]!.message_id).toBe("7384920192837465199");
    expect(parsed.msgs[0]!.seq).toBe("900719925474099311");
  });

  it("validates redirect_host strictly against *.weixin.qq.com and *.qq.com", () => {
    expect(isAllowedWeixinRedirectHost("ilinkai.weixin.qq.com")).toBe(true);
    expect(isAllowedWeixinRedirectHost("sz.ilink.weixin.qq.com:443")).toBe(true);
    expect(isAllowedWeixinRedirectHost("qq.com")).toBe(true);
    expect(isAllowedWeixinRedirectHost("evil-weixin.qq.com.attacker.tld")).toBe(false);
    expect(isAllowedWeixinRedirectHost("169.254.169.254")).toBe(false);
    expect(isAllowedWeixinRedirectHost("ilink.weixin.qq.com@evil.com")).toBe(false);
  });

  it("strips markdown including CJK single-asterisk italic cleanly without mangling math or underscores", () => {
    const out = filterMarkdownForWeixin(
      "## 今晚片单\n![poster](https://img.example/a.jpg)\n- **《沙丘2》** *强烈推荐中文斜体* — 文件 `Dune_Part_Two` (3 * 4)\n[打开详情](https://mediary.example/movie/1)",
    );
    expect(out).not.toContain("![poster]");
    expect(out).not.toContain("*强烈推荐中文斜体*");
    expect(out).toContain("强烈推荐中文斜体");
    expect(out).toContain("3 * 4");
    expect(out).toContain("【今晚片单】");
    expect(out).toContain("• 《沙丘2》 强烈推荐中文斜体 — 文件 Dune_Part_Two (3 * 4)");
    expect(out).toContain("打开详情 (https://mediary.example/movie/1)");
  });

  it("NEVER sets manual Content-Length (Node 24 compliance), sends required headers, and throws on non-zero sendMessage ret", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const seenBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (_input, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push(h);
      seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return jsonRes({ ret: -2001, errmsg: "context_token expired" });
    };

    const client = new WeixinIlinkClient(
      {
        botToken: "wx_tok_secret",
        accountId: "bot_acct_1",
        baseUrl: "https://ilinkai.weixin.qq.com",
        ownerUserId: "wx_owner_1",
      },
      mockFetch,
    );

    await expect(
      client.sendTextMessage({
        toUserId: "wx_owner_1",
        text: "测试消息",
        contextToken: "ctx_abc",
      }),
    ).rejects.toThrow(/-2001/);

    expect(seenHeaders).toHaveLength(1);
    const h = seenHeaders[0]!;
    // CRITICAL Node 24 invariant: NO Content-Length header!
    expect(Object.keys(h).map((k) => k.toLowerCase())).not.toContain("content-length");
    expect(h["iLink-App-Id"]).toBe(WEIXIN_ILINK_APP_ID);
    expect(h["iLink-App-ClientVersion"]).toBeTruthy();
    expect(h["X-WECHAT-UIN"]).toBeTruthy();
    expect(h.Authorization).toBe("Bearer wx_tok_secret");
    expect(seenBodies[0]).toHaveProperty("base_info");
  });

  it("handles all 8 QR login states including scaned_but_redirect whitelist & need_verifycode", async () => {
    let seenVerifyCode = "";
    const responses = [
      { status: "wait" },
      { status: "scaned_but_redirect", redirect_host: "sh.ilink.weixin.qq.com" },
      { status: "scaned_but_redirect", redirect_host: "evil.attacker.com" },
      { status: "need_verifycode" },
      { status: "verify_code_blocked" },
      { status: "expired" },
      { status: "binded_redirect", ilink_user_id: "wx_existing" },
      {
        status: "confirmed",
        bot_token: "tok_new_999",
        ilink_bot_id: "bot_id_999",
        ilink_user_id: "wx_owner_999",
        baseurl: "https://sh.ilink.weixin.qq.com",
      },
    ];
    let idx = 0;

    const mockFetch: typeof fetch = async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("get_bot_qrcode")) {
        return jsonRes({ ret: 0, qrcode: "qr_token_1", qrcode_img_content: "https://weixin.qq.com/qr/1" });
      }
      seenVerifyCode = u.searchParams.get("verify_code") ?? "";
      return jsonRes(responses[idx++]!);
    };

    const started = await startWeixinQrLogin({ fetchImpl: mockFetch });
    expect(started.qrcode).toBe("qr_token_1");

    expect((await pollWeixinQrStatus({ qrcode: "qr_token_1", fetchImpl: mockFetch })).status).toBe("wait");

    const redir = await pollWeixinQrStatus({ qrcode: "qr_token_1", fetchImpl: mockFetch });
    expect(redir).toEqual({
      status: "scaned_but_redirect",
      redirectBaseUrl: "https://sh.ilink.weixin.qq.com",
    });

    // Evil redirect host MUST throw security error
    await expect(pollWeixinQrStatus({ qrcode: "qr_token_1", fetchImpl: mockFetch })).rejects.toThrow(/不受信任/);

    expect((await pollWeixinQrStatus({ qrcode: "qr_token_1", fetchImpl: mockFetch })).status).toBe("need_verifycode");
    expect(
      (await pollWeixinQrStatus({ qrcode: "qr_token_1", verifyCode: "4829", fetchImpl: mockFetch })).status,
    ).toBe("verify_code_blocked");
    expect(seenVerifyCode).toBe("4829");

    expect((await pollWeixinQrStatus({ qrcode: "qr_token_1", fetchImpl: mockFetch })).status).toBe("expired");
    expect((await pollWeixinQrStatus({ qrcode: "qr_token_1", fetchImpl: mockFetch })).status).toBe("binded_redirect");

    const confirmed = await pollWeixinQrStatus({ qrcode: "qr_token_1", fetchImpl: mockFetch });
    expect(confirmed.status).toBe("confirmed");
    if (confirmed.status === "confirmed") {
      expect(confirmed.credentials.ownerUserId).toBe("wx_owner_999");
      expect(confirmed.credentials.baseUrl).toBe("https://sh.ilink.weixin.qq.com");
    }
  });

  it("prefers upload_full_url when uploading encrypted image to WeChat CDN", async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes("getuploadurl")) {
        return jsonRes({
          ret: 0,
          upload_full_url: "https://novac2c.cdn.weixin.qq.com/c2c/upload?full=1&sig=xyz",
          upload_param: "legacy_param_should_not_be_used",
        });
      }
      if (url.includes("novac2c.cdn.weixin.qq.com")) {
        return new Response("", {
          status: 200,
          headers: { "x-encrypted-param": "enc_download_handle_123" },
        });
      }
      if (url.includes("sendmessage")) {
        return jsonRes({ ret: 0 });
      }
      return jsonRes({ ret: 0 });
    };

    const client = new WeixinIlinkClient(
      {
        botToken: "tok",
        accountId: "bot",
        baseUrl: "https://ilinkai.weixin.qq.com",
        ownerUserId: "wx_owner",
      },
      mockFetch,
    );

    await client.sendImageMessage({
      toUserId: "wx_owner",
      imageBytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      contextToken: "ctx_1",
    });

    expect(calledUrls).toContain("https://novac2c.cdn.weixin.qq.com/c2c/upload?full=1&sig=xyz");
    expect(calledUrls.some((u) => u.includes("legacy_param_should_not_be_used"))).toBe(false);
  });
});

describe("WeixinMuseBot long-polling lifecycle", () => {
  it("persists sync_buf + context_token, drops non-allowFrom strangers, and aborts in-flight getUpdates immediately on stop()", async () => {
    let savedSyncBuf = "";
    const savedContextTokens: Record<string, string> = {};
    const sentTexts: string[] = [];
    const onUserTurn = vi.fn().mockResolvedValue({ text: "影伴回复：已为你查到《奥本海默》。" });
    let notifyStopCalled = false;
    let pollCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/ilink/bot/msg/notifystart")) return jsonRes({ ret: 0 });
      if (url.endsWith("/ilink/bot/msg/notifystop")) {
        notifyStopCalled = true;
        return jsonRes({ ret: 0 });
      }
      if (url.includes("getconfig")) return jsonRes({ ret: 0, typing_ticket: "ticket_1" });
      if (url.includes("sendtyping")) return jsonRes({ ret: 0 });
      if (url.includes("sendmessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          msg: { item_list: Array<{ text_item?: { text?: string } }> };
        };
        sentTexts.push(body.msg.item_list[0]?.text_item?.text ?? "");
        return jsonRes({ ret: 0 });
      }
      if (url.includes("getupdates")) {
        pollCount += 1;
        if (pollCount === 1) {
          return jsonRes({
            ret: 0,
            get_updates_buf: "cursor_v2",
            msgs: [
              {
                message_id: "7384920192837465001",
                from_user_id: "stranger_wx_id",
                message_type: WEIXIN_MESSAGE_TYPE_USER,
                context_token: "ctx_stranger",
                item_list: [{ type: 1, text_item: { text: "偷看片库" } }],
              },
              {
                message_id: "7384920192837465002",
                from_user_id: "owner_wx_id",
                message_type: WEIXIN_MESSAGE_TYPE_USER,
                context_token: "ctx_owner_fresh",
                item_list: [{ type: 1, text_item: { text: "帮我查奥本海默" } }],
              },
            ],
          });
        }
        // Second poll hangs for 35s until aborted by stop()!
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      }
      return jsonRes({ ret: 0 });
    };

    const bot = new WeixinMuseBot({
      credentials: {
        botToken: "wx_tok",
        accountId: "wx_bot",
        baseUrl: "https://ilinkai.weixin.qq.com",
        ownerUserId: "owner_wx_id",
      },
      fetchImpl: mockFetch,
      getSyncBuf: async () => savedSyncBuf,
      saveSyncBuf: async (buf) => {
        savedSyncBuf = buf;
      },
      getAllowFrom: async () => ["owner_wx_id"],
      getContextToken: async (u) => savedContextTokens[u],
      saveContextToken: async (u, t) => {
        savedContextTokens[u] = t;
      },
      onUserTurn,
    });

    bot.start();
    await vi.waitFor(() => {
      expect(sentTexts).toHaveLength(1);
    });

    // Stranger dropped, owner processed, cursor & context_token persisted
    expect(onUserTurn).toHaveBeenCalledTimes(1);
    expect(onUserTurn).toHaveBeenCalledWith({
      channel: "wechat",
      externalUserId: "owner_wx_id",
      externalMessageId: "7384920192837465002",
      text: "帮我查奥本海默",
    });
    expect(savedSyncBuf).toBe("cursor_v2");
    expect(savedContextTokens.owner_wx_id).toBe("ctx_owner_fresh");
    expect(savedContextTokens.stranger_wx_id).toBeUndefined();

    // Calling stop() must abort the 35s hanging getUpdates in milliseconds and invoke notifyStop!
    const t0 = Date.now();
    await bot.stop();
    expect(Date.now() - t0).toBeLessThan(500);
    expect(notifyStopCalled).toBe(true);
  });

  it("attempts ONE notifyStart recovery on errcode -14 then halts with session_expired (no 1h zombie sleep)", async () => {
    const statuses: WeixinChannelStatusSnapshot[] = [];
    let notifyStartCount = 0;
    let getUpdatesCount = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/ilink/bot/msg/notifystart")) {
        notifyStartCount += 1;
        return jsonRes({ ret: 0 });
      }
      if (url.endsWith("/ilink/bot/msg/notifystop")) return jsonRes({ ret: 0 });
      if (url.includes("getupdates")) {
        getUpdatesCount += 1;
        return jsonRes({ errcode: -14, errmsg: "session timeout" });
      }
      return jsonRes({ ret: 0 });
    };

    const bot = new WeixinMuseBot({
      credentials: {
        botToken: "wx_expired",
        accountId: "wx_bot",
        baseUrl: "https://ilinkai.weixin.qq.com",
        ownerUserId: "owner_wx",
      },
      fetchImpl: mockFetch,
      sessionRetryDelayMs: 10,
      getSyncBuf: async () => "",
      saveSyncBuf: async () => undefined,
      getAllowFrom: async () => ["owner_wx"],
      getContextToken: async () => undefined,
      saveContextToken: async () => undefined,
      onUserTurn: async () => ({ text: "" }),
      onStatusChange: (s) => {
        statuses.push(s);
      },
    });

    bot.start();
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === "session_expired")).toBe(true);
    });
    // Initial notifyStart + 1 recovery notifyStart; 2 getUpdates calls then clean halt!
    expect(notifyStartCount).toBe(2);
    expect(getUpdatesCount).toBe(2);
    await bot.stop();
  });

  it("gives the 405 GET fallback a fresh timeout signal while preserving caller cancellation", async () => {
    const { startWeixinQrLogin } = await import("./wechat-ilink.js");
    const signals: AbortSignal[] = [];
    const controller = new AbortController();
    const res = await startWeixinQrLogin({
      baseUrl: "https://ilinkai.weixin.qq.com",
      timeoutMs: 2_000,
      signal: controller.signal,
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init!.signal!);
        if (init?.method === "POST") {
          return new Response("method not allowed", { status: 405 });
        }
        return jsonRes({ qrcode: "qr_123", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr.png" });
      },
    });
    expect(res.qrcode).toBe("qr_123");
    expect(signals).toHaveLength(2);
    expect(signals[0]).not.toBe(signals[1]);
    expect(signals[1]!.aborted).toBe(false);
    controller.abort();
    expect(signals[1]!.aborted).toBe(true);
  });
});
