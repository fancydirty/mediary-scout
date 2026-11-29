import { NextRequest } from "next/server";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { GET as tgGet, POST as tgPost } from "../../app/api/channels/telegram/route";
import { GET as wxGet } from "../../app/api/channels/wechat/route";
import { POST as wxQrPoll } from "../../app/api/channels/wechat/qr/poll/route";
import { POST as wxQrStart } from "../../app/api/channels/wechat/qr/start/route";
import {
  CHANNEL_TG_BOT_TOKEN_KEY,
  CHANNEL_TG_PAIRING_PENDING_KEY,
  CHANNEL_WX_CREDENTIALS_KEY,
  consumePendingConfirmationById,
  getTelegramConfig,
  getWeixinConfig,
  stagePendingConfirmation,
} from "./channel-store";
import { handleChannelConfirmCallback, runMuseChannelTurn } from "./run-channel-turn";

vi.mock("server-only", () => ({}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../demo-mode", () => ({
  isDemoMode: () => false,
}));

const executeMuseActionMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    ok: true,
    status: "queued",
    httpStatus: 200,
    message: "已将《沙丘2》加入后台获取队列。",
  }),
);

vi.mock("./execute-action", async () => {
  const actual = await vi.importActual<typeof import("./execute-action")>("./execute-action");
  return {
    ...actual,
    executeMuseAction: executeMuseActionMock,
  };
});

vi.mock("../channel-supervisor", () => ({
  reloadChannel: vi.fn().mockResolvedValue(undefined),
  withAccountChannelTransition: vi.fn(
    async (
      _accountId: string,
      _channel: string,
      mutate: () => Promise<unknown>,
      options?: { afterReconcile?: (result: unknown, reconcileOutcome: "started" | "stopped") => Promise<void> },
    ) => {
      const res = await mutate();
      if (options?.afterReconcile) await options.afterReconcile(res, "started");
      return res;
    },
  ),
  stopAllChannels: vi.fn().mockResolvedValue(undefined),
  startChannelSupervisor: vi.fn(),
}));

const state = vi.hoisted(() => ({ repo: null as InMemoryWorkflowRepository | null }));

vi.mock("../workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../workflow-runtime")>("../workflow-runtime");
  return {
    ...actual,
    getWorkflowRepository: () => state.repo!,
    getAccountScopedSettings: (acctId: string) => ({
      getSetting: (key: string) => state.repo!.getAccountSetting(acctId, key),
      setSetting: (key: string, val: string) => state.repo!.setAccountSetting(acctId, key, val),
    }),
    getCurrentAccountId: vi.fn().mockResolvedValue("acct_ch_test"),
  };
});

const ACCOUNT_ID = "acct_ch_test";

function createToolCallingModel(): MockLanguageModelV3 {
  let step = 0;
  return new MockLanguageModelV3({
    doGenerate: async () => {
      step += 1;
      if (step === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "tc_acq_1",
              toolName: "acquireMovie",
              input: JSON.stringify({
                tmdbId: 693134,
                title: "沙丘2",
                year: 2024,
                reason: "自动搜索高清中字版并入库",
              }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: {
            inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 40, text: 0, reasoning: 0 },
          },
          warnings: [],
        };
      }
      return {
        content: [{ type: "text", text: "已为你准备好《沙丘2》的入库方案，请确认。" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 180, noCache: 180, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 30, text: 30, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
}

describe("Headless Muse channel turns (WeChat / Telegram parity & safety)", () => {
  let repo: InMemoryWorkflowRepository;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    repo = new InMemoryWorkflowRepository();
    state.repo = repo;
    executeMuseActionMock.mockClear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    state.repo = null;
    vi.restoreAllMocks();
  });

  it("writes muse_messages with channel='wechat', stages mutation WITHOUT auto-executing, deduplicates retries, and executes ONLY on '确认'", async () => {
    const model = createToolCallingModel();

    // 1. User asks via WeChat -> mutating tool MUST be intercepted, NOT executed!
    const turn1 = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model,
      input: {
        channel: "wechat",
        externalUserId: "wx_owner_1",
        externalMessageId: "msg_wx_1001",
        text: "帮我把沙丘2加入片库",
      },
    });

    expect(executeMuseActionMock).not.toHaveBeenCalled();
    expect(turn1.pendingConfirmation).toBeDefined();
    expect(turn1.pendingConfirmation!.title).toBe("沙丘2");
    expect(turn1.pendingConfirmation!.action).toBe("acquire_movie");

    // Verify unified muse_messages persisted with channel: "wechat"
    const history1 = await repo.listMuseMessages(ACCOUNT_ID, { limit: 20 });
    expect(
      history1.some((m) => /^ch_wechat_[0-9a-f]{32}$/.test(m.id) && m.channel === "wechat" && m.role === "user"),
    ).toBe(true);
    expect(history1.some((m) => m.role === "assistant" && m.channel === "wechat")).toBe(true);

    // 2. Network redelivery of same externalMessageId -> idempotently ignored!
    const dup = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model,
      input: {
        channel: "wechat",
        externalUserId: "wx_owner_1",
        externalMessageId: "msg_wx_1001",
        text: "帮我把沙丘2加入片库",
      },
    });
    expect(dup.deduplicated).toBe(true);
    expect(executeMuseActionMock).not.toHaveBeenCalled();

    // 3. WeChat user replies "确认" -> atomically consumes pending confirmation & calls executeMuseAction!
    const turn2 = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model,
      input: {
        channel: "wechat",
        externalUserId: "wx_owner_1",
        externalMessageId: "msg_wx_1002",
        text: "确认",
      },
    });

    expect(executeMuseActionMock).toHaveBeenCalledTimes(1);
    expect(turn2.text).toContain("沙丘2");

    // 4. Another "确认" does NOT re-execute the already-consumed confirmation!
    executeMuseActionMock.mockClear();
    const resAgain = await handleChannelConfirmCallback({
      accountId: ACCOUNT_ID,
      repo,
      callback: {
        confirmId: turn1.pendingConfirmation!.confirmId,
        decision: "ok",
        externalUserId: "wx_owner_1",
      },
    });
    expect(resAgain.ok).toBe(false);
    expect(resAgain.alreadyConsumed).toBe(true);
    expect(executeMuseActionMock).not.toHaveBeenCalled();
  });

  it("handles Telegram inline callback confirm atomically so double-tapping executes ONLY once", async () => {
    const model = createToolCallingModel();
    const turn = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model,
      input: {
        channel: "telegram",
        externalUserId: "888001",
        externalMessageId: "tg_501",
        text: "把沙丘2入库",
      },
    });
    const confirmId = turn.pendingConfirmation!.confirmId;

    // Wrong user cannot consume owner's confirmation
    const intruder = await handleChannelConfirmCallback({
      accountId: ACCOUNT_ID,
      repo,
      callback: { confirmId, decision: "ok", externalUserId: "999999" },
    });
    expect(intruder.ok).toBe(false);
    expect(executeMuseActionMock).not.toHaveBeenCalled();

    // Concurrent Promise.all double-click burst: ONLY ONE succeeds and executes!
    const burst = await Promise.all([
      handleChannelConfirmCallback({
        accountId: ACCOUNT_ID,
        repo,
        callback: { confirmId, decision: "ok", externalUserId: "888001" },
      }),
      handleChannelConfirmCallback({
        accountId: ACCOUNT_ID,
        repo,
        callback: { confirmId, decision: "ok", externalUserId: "888001" },
      }),
      handleChannelConfirmCallback({
        accountId: ACCOUNT_ID,
        repo,
        callback: { confirmId, decision: "ok", externalUserId: "888001" },
      }),
    ]);

    expect(burst.filter((r) => r.ok)).toHaveLength(1);
    expect(burst.filter((r) => r.alreadyConsumed)).toHaveLength(2);
    expect(executeMuseActionMock).toHaveBeenCalledTimes(1);
  });

  it("fails closed when CAS retries exhaust (NEVER falls back to lockless setAccountSetting) and allows retry after transient LLM failure", async () => {
    const staged = await stagePendingConfirmation({
      repo,
      accountId: ACCOUNT_ID,
      channel: "telegram",
      externalUserId: "888001",
      payload: {
        action: "acquire_movie",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
      },
    });

    // Force permanent CAS contention: consume MUST fail-closed and NEVER call setAccountSetting!
    const setSpy = vi.spyOn(repo, "setAccountSetting");
    const casSpy = vi.spyOn(repo, "compareAndSetAccountSetting").mockResolvedValue(false);
    const failedConsume = await consumePendingConfirmationById({
      repo,
      accountId: ACCOUNT_ID,
      confirmId: staged.confirmId,
      externalUserId: "888001",
    });
    expect(failedConsume.status).toBe("missing_or_expired");
    expect(setSpy).not.toHaveBeenCalled();
    casSpy.mockRestore();
    setSpy.mockRestore();

    // Transient LLM failure on attempt 1 MUST NOT permanently swallow retry of the same externalMessageId!
    let calls = 0;
    const flakyModel = new MockLanguageModelV3({
      doGenerate: async () => {
        calls += 1;
        if (calls === 1) throw new Error("upstream 503 overloaded");
        return {
          content: [{ type: "text", text: "重试成功：为你找到了《星际穿越》。" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 20, text: 20, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });

    await expect(
      runMuseChannelTurn({
        accountId: ACCOUNT_ID,
        repo,
        model: flakyModel,
        input: {
          channel: "wechat",
          externalUserId: "wx_owner",
          externalMessageId: "retry_msg_99",
          text: "推荐星际穿越",
        },
      }),
    ).rejects.toThrow(/503/);

    const retried = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: flakyModel,
      input: {
        channel: "wechat",
        externalUserId: "wx_owner",
        externalMessageId: "retry_msg_99",
        text: "推荐星际穿越",
      },
    });
    expect(retried.deduplicated).toBeUndefined();
    expect(retried.text).toContain("星际穿越");

    // Once assistant reply IS persisted, subsequent redelivery IS deduplicated!
    const afterSuccess = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: flakyModel,
      input: {
        channel: "wechat",
        externalUserId: "wx_owner",
        externalMessageId: "retry_msg_99",
        text: "推荐星际穿越",
      },
    });
    expect(afterSuccess.deduplicated).toBe(true);
  });

  it("enforces CSRF & zero-secret-leak on channel API routes and completes WeChat QR start -> redirect -> confirmed flow", async () => {
    await repo.setAccountSetting(ACCOUNT_ID, CHANNEL_TG_BOT_TOKEN_KEY, "123456:SUPER_SECRET_TG_TOKEN");
    await repo.setAccountSetting(
      ACCOUNT_ID,
      CHANNEL_TG_PAIRING_PENDING_KEY,
      JSON.stringify([
        {
          code: "ABCD2345",
          userId: "777001",
          username: "owner_tg",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ]),
    );
    await repo.setAccountSetting(
      ACCOUNT_ID,
      CHANNEL_WX_CREDENTIALS_KEY,
      JSON.stringify({
        botToken: "SUPER_SECRET_WX_TOKEN",
        accountId: "wx_bot_acct",
        baseUrl: "https://ilinkai.weixin.qq.com",
        ownerUserId: "wx_owner_secret_id",
      }),
    );

    // GET never exposes plaintext tokens!
    const tgStateRes = await tgGet();
    const tgText = await tgStateRes.text();
    expect(tgText).not.toContain("SUPER_SECRET_TG_TOKEN");

    const wxStateRes = await wxGet();
    const wxText = await wxStateRes.text();
    expect(wxText).not.toContain("SUPER_SECRET_WX_TOKEN");

    // Cross-origin CSRF rejected with 403
    const csrfRes = await tgPost(
      new NextRequest("http://localhost:3000/api/channels/telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://evil.example.com",
          host: "localhost:3000",
        },
        body: JSON.stringify({ action: "approve_pairing", code: "ABCD2345" }),
      }),
    );
    expect(csrfRes.status).toBe(403);

    // Same-origin approve pairing succeeds and adds userId to allowFrom
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const approveRes = await tgPost(
      new NextRequest("http://localhost:3000/api/channels/telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "http://localhost:3000",
          host: "localhost:3000",
        },
        body: JSON.stringify({ action: "approve_pairing", code: "ABCD2345" }),
      }),
    );
    expect(approveRes.status).toBe(200);
    const tgCfg = await getTelegramConfig(repo, ACCOUNT_ID);
    expect(tgCfg.allowFrom).toContain("777001");
    expect(tgCfg.pendingPairings).toHaveLength(0);

    // WeChat QR Start -> Poll(scaned_but_redirect) -> Poll(confirmed) persists credentials & locks allowFrom
    let pollStep = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes("get_bot_qrcode")) {
        return new Response(
          JSON.stringify({ ret: 0, qrcode: "qr_live_1", qrcode_img_content: "https://weixin.qq.com/x/1" }),
          { status: 200 },
        );
      }
      pollStep += 1;
      if (pollStep === 1) {
        return new Response(
          JSON.stringify({ status: "scaned_but_redirect", redirect_host: "sz.ilink.weixin.qq.com" }),
          { status: 200 },
        );
      }
      expect(u).toContain("https://sz.ilink.weixin.qq.com/");
      return new Response(
        JSON.stringify({
          status: "confirmed",
          bot_token: "fresh_wx_token_888",
          ilink_bot_id: "fresh_bot_id",
          ilink_user_id: "fresh_owner_id",
          baseurl: "https://sz.ilink.weixin.qq.com",
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const startRes = await wxQrStart(
      new NextRequest("http://localhost:3000/api/channels/wechat/qr/start", {
        method: "POST",
        headers: { origin: "http://localhost:3000", host: "localhost:3000" },
      }),
    );
    expect(startRes.status).toBe(200);
    const { sessionId, qrDataUrl } = (await startRes.json()) as { sessionId: string; qrDataUrl: string };
    expect(qrDataUrl.startsWith("data:image/png;base64,")).toBe(true);

    const poll1 = await wxQrPoll(
      new NextRequest("http://localhost:3000/api/channels/wechat/qr/poll", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "http://localhost:3000",
          host: "localhost:3000",
        },
        body: JSON.stringify({ sessionId }),
      }),
    );
    expect((await poll1.json()).status).toBe("scaned");

    const poll2 = await wxQrPoll(
      new NextRequest("http://localhost:3000/api/channels/wechat/qr/poll", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "http://localhost:3000",
          host: "localhost:3000",
        },
        body: JSON.stringify({ sessionId }),
      }),
    );
    expect((await poll2.json()).status).toBe("confirmed");

    const wxCfg = await getWeixinConfig(repo, ACCOUNT_ID);
    expect(wxCfg.credentials?.botToken).toBe("fresh_wx_token_888");
    expect(wxCfg.allowFrom).toEqual(["fresh_owner_id"]);
    expect(wxCfg.enabled).toBe(true);
  });
});
