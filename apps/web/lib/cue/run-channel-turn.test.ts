import { NextRequest } from "next/server";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { GET as tgGet, POST as tgPost } from "../../app/api/channels/telegram/route";
import { GET as wxGet } from "../../app/api/channels/wechat/route";
import { POST as wxQrPoll } from "../../app/api/channels/wechat/qr/poll/route";
import { POST as wxQrStart } from "../../app/api/channels/wechat/qr/start/route";
import {
  CHANNEL_PENDING_CONFIRMATIONS_KEY,
  CHANNEL_TG_BOT_TOKEN_KEY,
  CHANNEL_TG_PAIRING_PENDING_KEY,
  CHANNEL_WX_CREDENTIALS_KEY,
  consumePendingConfirmationById,
  getTelegramConfig,
  getWeixinConfig,
  stagePendingConfirmation,
} from "./channel-store";
import {
  CHANNEL_TURN_TIMEOUT_MS,
  handleChannelConfirmCallback,
  isExplicitChannelApprovalText,
  runMuseChannelTurn,
  sanitizeChannelTurnError,
} from "./run-channel-turn";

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
    executeCueAction: executeMuseActionMock,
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

const mockUsage = {
  inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 40, text: 0, reasoning: 0 },
};

function createToolCallingModel(searchFirst = false): MockLanguageModelV3 {
  let step = 0;
  return new MockLanguageModelV3({
    doGenerate: async () => {
      step += 1;
      if (searchFirst && step === 1) return {
        content: [{ type: "tool-call", toolCallId: "tc_search", toolName: "searchTmdb", input: JSON.stringify({ query: "沙丘2" }) }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: mockUsage,
        warnings: [],
      };
      if (step === (searchFirst ? 2 : 1)) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "tc_acq_1",
              toolName: "acquireMovie",
              input: JSON.stringify({
                tmdbId: 693134,
                title: "模型自拟片名",
                year: 1900,
                posterPath: "/wrong.jpg",
                candidateId: "tmdb_movie_157002",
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
    const model = createToolCallingModel(true);

    // 1. User asks via WeChat -> mutating tool MUST be intercepted, NOT executed!
    const turn1 = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model,
      searchCatalog: async (query) => ({
        query, state: "ready", cacheStatus: "miss",
        candidates: [{
          id: "tmdb_movie_693134", tmdbId: 693134, title: "沙丘2", originalTitle: "Dune: Part Two", year: 2024,
          posterPath: "/canonical.jpg", mediaType: "movie", overview: "", backdropPath: null,
          selectedSeasonNumber: null, totalEpisodes: null, latestAiredEpisode: null, seasonNumbers: [],
          action: { state: "can_request", disabled: false, label: "获取", workflowRunId: null },
        }],
      }),
      input: {
        channel: "wechat",
        externalUserId: "wx_owner_1",
        externalMessageId: "msg_wx_1001",
        text: "帮我把沙丘2加入片库",
      },
    });

    expect(executeMuseActionMock).not.toHaveBeenCalled();
    expect(turn1.pendingConfirmation).toBeDefined();
    expect(turn1.pendingConfirmation).toMatchObject({
      title: "沙丘2", action: "acquire_movie", year: 2024, posterPath: "/canonical.jpg", candidateId: "tmdb_movie_693134",
    });

    // Verify unified muse_messages persisted with channel: "wechat"
    const history1 = await repo.listMuseMessages(ACCOUNT_ID, { limit: 20 });
    expect(
      history1.some((m) => /^ch_wechat_[0-9a-f]{32}$/.test(m.id) && m.channel === "wechat" && m.role === "user"),
    ).toBe(true);
    expect(history1.some((m) => m.role === "assistant" && m.channel === "wechat" && m.partsJson.includes("data-cue-verified-media"))).toBe(true);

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

  it.each(["wechat", "telegram"] as const)("round-trips subtitle episode scope through %s confirmation", async (channel) => {
    await repo.appendMuseMessage({
      accountId: ACCOUNT_ID, id: `verified_${channel}`, role: "assistant", channel, createdAt: "2026-01-01T00:00:00Z",
      partsJson: JSON.stringify([{ type: "data-cue-verified-media", data: [{ tmdbId: 123, mediaType: "tv", title: "Example show" }] }]),
    });
    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => (++step === 1 ? {
        content: [{ type: "tool-call", toolCallId: "tc_subs", toolName: "fetchSubtitles", input: JSON.stringify({
          tmdbId: 123, mediaType: "tv", title: "Example show", reason: "简中", seasonNumber: 0, episodeNumber: 4,
        }) }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: mockUsage, warnings: [],
      } : {
        content: [{ type: "text", text: "请确认补字幕。" }],
        finishReason: { unified: "stop", raw: "stop" }, usage: mockUsage, warnings: [],
      }),
    });
    const externalUserId = `owner_${channel}`;
    const turn = await runMuseChannelTurn({ accountId: ACCOUNT_ID, repo, model, input: {
      channel, externalUserId, externalMessageId: "sub1", text: "给 Example show 特别篇第 4 集补字幕",
    } });
    const subtitleScope = { action: "fetch_subtitles", tmdbId: 123, seasonNumber: 0, episodeNumber: 4 };
    expect(turn.pendingConfirmation).toMatchObject(subtitleScope);
    expect(executeMuseActionMock).not.toHaveBeenCalled();
    if (channel === "telegram") {
      await handleChannelConfirmCallback({ accountId: ACCOUNT_ID, repo,
        callback: { confirmId: turn.pendingConfirmation!.confirmId, externalUserId, decision: "ok" },
      });
    } else {
      await runMuseChannelTurn({ accountId: ACCOUNT_ID, repo, model, input: { channel, externalUserId, externalMessageId: "sub2", text: "确认" } });
    }
    expect(executeMuseActionMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ input: expect.objectContaining(subtitleScope) }));
  });

  it("does not stage an unverified media ID on a text channel", async () => {
    const result = await runMuseChannelTurn({
      accountId: ACCOUNT_ID, repo, model: createToolCallingModel(),
      input: { channel: "telegram", externalUserId: "888001", externalMessageId: "unknown_id", text: "你好" },
    });
    expect(result.pendingConfirmation).toBeUndefined();
    expect(await repo.getAccountSetting(ACCOUNT_ID, CHANNEL_PENDING_CONFIRMATIONS_KEY)).toBeNull();
    expect(executeMuseActionMock).not.toHaveBeenCalled();
  });

  it.each([{ unique: false, readSteps: 3 }, { unique: true, readSteps: 9 }])(
    "forces a final text-only channel step after $readSteps lookups (unique=$unique)", async ({ unique, readSteps }) => {
      let step = 0;
      const model = new MockLanguageModelV3({
        doGenerate: async ({ toolChoice }) => {
          step += 1;
          const done = toolChoice?.type === "none";
          return {
            content: done ? [{ type: "text", text: "核对完毕。" }] : [{
              type: "tool-call", toolCallId: `tc_loop_${step}`, toolName: "searchTmdb",
              input: JSON.stringify({ query: unique ? `关键词 ${step}` : "同一个搜索词" }),
            }],
            finishReason: { unified: done ? "stop" : "tool-calls", raw: done ? "stop" : "tool_calls" },
            usage: mockUsage, warnings: [],
          };
        },
      });
      const searchCatalog = vi.fn(async (query: string) => ({ query, state: "ready" as const, cacheStatus: "miss" as const, candidates: [] }));
      const result = await runMuseChannelTurn({
        accountId: ACCOUNT_ID, repo, model, searchCatalog,
        input: { channel: "wechat", externalUserId: "wx_loop", externalMessageId: `loop_${unique}`, text: "近况如何？" },
      });
      expect(step).toBe(readSteps + 1);
      expect(searchCatalog).toHaveBeenCalledTimes(unique ? readSteps : 1);
      expect(result.text).toBe("核对完毕。");
    },
  );

  it("handles Telegram inline callback confirm atomically so double-tapping executes ONLY once", async () => {
    await repo.appendMuseMessage({
      accountId: ACCOUNT_ID, id: "a_prior_search", role: "assistant", channel: "telegram", createdAt: "2026-01-01T00:00:00Z",
      partsJson: JSON.stringify([{ type: "data-cue-verified-media", data: [{ tmdbId: 693134, mediaType: "movie", title: "沙丘2" }] }]),
    });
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

  it("tightens natural-language approval so casual '好/行/嗯/ok' NEVER execute pending actions, while explicit commands do", async () => {
    // Pure predicate checks
    for (const casual of ["好", "好的", "行", "嗯", "可以", "ok", "OK", "确定", "开始", "执行", "确认一下是4K吗"]) {
      expect(isExplicitChannelApprovalText(casual)).toBe(false);
    }
    for (const explicit of ["确认", "确认执行", "确认入库", "确认换源", "确认下载", "确认 1", "确认1", "yes", "y"]) {
      expect(isExplicitChannelApprovalText(explicit)).toBe(true);
    }

    // End-to-end: stage a pending confirmation, then send casual "好" / "行" / "嗯" -> MUST NOT call executeMuseAction!
    await stagePendingConfirmation({
      repo,
      accountId: ACCOUNT_ID,
      channel: "wechat",
      externalUserId: "wx_owner_casual",
      payload: {
        action: "acquire_movie",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
      },
    });

    const chatOnlyModel = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: "好的，如需入库请直接回复「确认」。" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      }),
    });

    for (const [idx, casual] of ["好", "行", "嗯"].entries()) {
      await runMuseChannelTurn({
        accountId: ACCOUNT_ID,
        repo,
        model: chatOnlyModel,
        input: {
          channel: "wechat",
          externalUserId: "wx_owner_casual",
          externalMessageId: `casual_${idx}`,
          text: casual,
        },
      });
    }
    expect(executeMuseActionMock).not.toHaveBeenCalled();

    // Explicit "确认入库" DOES consume and execute the pending confirmation!
    const confirmed = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: chatOnlyModel,
      input: {
        channel: "wechat",
        externalUserId: "wx_owner_casual",
        externalMessageId: "explicit_confirm_1",
        text: "确认入库",
      },
    });
    expect(executeMuseActionMock).toHaveBeenCalledTimes(1);
    expect(confirmed.text).toContain("沙丘2");
  });

  it("supports AbortSignal cancellation, enforces turn timeout (default 90s), isolates multi-user dedup IDs, and sanitizes errors", async () => {
    expect(CHANNEL_TURN_TIMEOUT_MS).toBe(90_000);

    // 1. External AbortSignal interrupts a hung model call immediately
    const hungModel = new MockLanguageModelV3({
      doGenerate: () => new Promise(() => undefined),
    });
    const controller = new AbortController();
    const abortedPromise = runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: hungModel,
      signal: controller.signal,
      input: {
        channel: "telegram",
        externalUserId: "u_abort",
        externalMessageId: "hung_1",
        text: "找一部电影",
      },
    });
    setTimeout(() => controller.abort(), 15);
    await expect(abortedPromise).rejects.toThrow("已中断");

    // 2. Per-turn timeout interrupts a hung model call cleanly
    await expect(
      runMuseChannelTurn({
        accountId: ACCOUNT_ID,
        repo,
        model: hungModel,
        timeoutMs: 25,
        input: {
          channel: "telegram",
          externalUserId: "u_timeout",
          externalMessageId: "hung_2",
          text: "找一部电影",
        },
      }),
    ).rejects.toThrow("超时");

    // 3. Raw stack traces / internal JSON errors are sanitized before propagating to chat channels
    const leakyModel = new MockLanguageModelV3({
      doGenerate: async () => {
        throw new Error('{"error":{"sql":"SELECT * FROM secrets","token":"sk-topsecret"}}\n    at run (/app/db.ts:1)');
      },
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let caughtErr: Error | null = null;
    try {
      await runMuseChannelTurn({
        accountId: ACCOUNT_ID,
        repo,
        model: leakyModel,
        input: {
          channel: "wechat",
          externalUserId: "wx_err",
          externalMessageId: "err_1",
          text: "测试报错清洗",
        },
      });
    } catch (e) {
      caughtErr = e as Error;
    }
    warnSpy.mockRestore();
    expect(caughtErr).not.toBeNull();
    expect(caughtErr!.message).toBe("影伴暂时遇到内部异常，请稍后再试。");
    expect(caughtErr!.message).not.toContain("SELECT");
    expect(caughtErr!.message).not.toContain("sk-topsecret");
    expect(sanitizeChannelTurnError(new Error("HTTP 401 invalid api key")).message).toContain("鉴权");

    // 4. Two distinct users/chats sending the SAME numeric externalMessageId="12" must NOT deduplicate each other
    const echoModel = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: "收到" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        warnings: [],
      }),
    });
    const rUserA = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: echoModel,
      input: {
        channel: "telegram",
        externalUserId: "10001",
        externalMessageId: "12",
        text: "你好",
      },
    });
    const rUserB = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: echoModel,
      input: {
        channel: "telegram",
        externalUserId: "20002",
        externalMessageId: "12",
        text: "你好",
      },
    });
    expect(rUserA.deduplicated).toBeUndefined();
    expect(rUserB.deduplicated).toBeUndefined();
  });

  it("blocks SSRF (DNS rebinding to metadata/loopback/private IP) and HTTP 307 redirects on Telegram custom apiRoot", async () => {
    const { setLlmEndpointTestHooksForTests } = await import("../llm-endpoint-guard");
    const fetchSpy = vi.fn(async () =>
      new Response("", { status: 307, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
    );
    try {
      setLlmEndpointTestHooksForTests({
        lookupImpl: async (hostname: string) => {
          if (hostname === "tg-rebind-imds.evil.test") return [{ address: "169.254.169.254", family: 4 }];
          if (hostname === "tg-rebind-loopback.evil.test") return [{ address: "127.0.0.1", family: 4 }];
          if (hostname === "tg-rebind-lan.evil.test") return [{ address: "192.168.1.50", family: 4 }];
          if (hostname === "tg-rebind-aliyun.evil.test") return [{ address: "::ffff:100.100.100.200", family: 6 }];
          return [{ address: "93.184.216.34", family: 4 }];
        },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      });

      const blockedRoots = [
        "http://proxy.example.com",
        "https://127.0.0.1:8443",
        "https://localhost:8443",
        "https://169.254.169.254",
        "https://100.100.100.200",
        "https://169.254.169.254.nip.io",
        "https://tg-rebind-imds.evil.test",
        "https://tg-rebind-loopback.evil.test",
        "https://tg-rebind-lan.evil.test",
        "https://tg-rebind-aliyun.evil.test",
      ];
      for (const badRoot of blockedRoots) {
        const res = await tgPost(
          new NextRequest("http://localhost:3000/api/channels/telegram", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              origin: "http://localhost:3000",
              host: "localhost:3000",
            },
            body: JSON.stringify({
              action: "save",
              token: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789",
              apiRoot: badRoot,
            }),
          }),
        );
        expect(res.status, `expected 400 for ${badRoot}`).toBe(400);
      }
      expect(fetchSpy).not.toHaveBeenCalled();

      // Public HTTPS custom apiRoot that attempts a 307 redirect MUST be rejected (redirect: error)
      const redirectRes = await tgPost(
        new NextRequest("http://localhost:3000/api/channels/telegram", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            origin: "http://localhost:3000",
            host: "localhost:3000",
          },
          body: JSON.stringify({
            action: "save",
            token: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789",
            apiRoot: "https://tg-redirect.example.com",
          }),
        }),
      );
      expect(redirectRes.status).toBe(400);
      expect(fetchSpy).toHaveBeenCalled();
      const firstInit = (fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1];
      expect(firstInit?.redirect).toBe("error");
    } finally {
      setLlmEndpointTestHooksForTests(null);
    }
  });

  it("executes WeChat & Telegram /status, /new, /new <prompt>, /retry, and unknown /foo with 0 unnecessary LLM calls and scopes subsequent turns to the new segment", async () => {
    let llmCallCount = 0;
    let capturedPromptJson = "";
    const trackingModel = new MockLanguageModelV3({
      doGenerate: async (params) => {
        llmCallCount += 1;
        capturedPromptJson = JSON.stringify(params.prompt);
        return {
          content: [{ type: "text", text: `第 ${llmCallCount} 次模型回复` }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 20, text: 20, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });

    await repo.upsertConnectedStorage({
      id: "cs_wx_1",
      accountId: ACCOUNT_ID,
      provider: "pan115",
      providerUid: "u115",
      label: "115 主力盘",
      payload: {},
      createdAt: "2026-12-03T10:00:00.000Z",
    });

    // 1. Normal turn in Segment 1
    const seg1Turn = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: trackingModel,
      input: {
        channel: "wechat",
        externalUserId: "wx_u1",
        externalMessageId: "wx_seg1_1",
        text: "我想找老版攻壳机动队",
      },
    });
    expect(seg1Turn.text).toContain("第 1 次模型回复");
    expect(llmCallCount).toBe(1);

    // 2. `/status` on Telegram -> 0 LLM calls, deterministic snapshot, NOT persisted to muse_messages
    const statusReply = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: trackingModel,
      input: {
        channel: "telegram",
        externalUserId: "tg_u1",
        externalMessageId: "tg_status_1",
        text: "/status",
      },
    });
    expect(llmCallCount).toBe(1);
    expect(statusReply.text).toContain("115 主力盘（正常）");
    expect(statusReply.text).toContain("当前话题 2 条消息");

    // Unknown `/foo` -> 0 LLM calls, polite hint
    const unknownReply = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: trackingModel,
      input: {
        channel: "wechat",
        externalUserId: "wx_u1",
        externalMessageId: "wx_unknown_1",
        text: "/foo",
      },
    });
    expect(llmCallCount).toBe(1);
    expect(unknownReply.text).toContain("/new");
    expect(unknownReply.text).toContain("/status");

    // 3. Bare `/new` on WeChat -> 0 LLM calls, rolls segment non-destructively
    const newReply = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: trackingModel,
      input: {
        channel: "wechat",
        externalUserId: "wx_u1",
        externalMessageId: "wx_new_1",
        text: "/new",
      },
    });
    expect(llmCallCount).toBe(1);
    expect(newReply.text).toContain("新一段话题");

    // Archived Segment 1 messages remain searchable via repo.searchMuseMessages!
    const archivedHits = await repo.searchMuseMessages(ACCOUNT_ID, "攻壳机动队");
    expect(archivedHits.length).toBe(1);

    // 4. Subsequent turn in Segment 2 MUST NOT include Segment 1 ("攻壳机动队") or "/status" / "/new" in LLM prompt!
    const seg2Turn = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: trackingModel,
      input: {
        channel: "telegram",
        externalUserId: "tg_u1",
        externalMessageId: "tg_seg2_1",
        text: "今晚换个口味看合家欢动画",
      },
    });
    expect(llmCallCount).toBe(2);
    expect(seg2Turn.text).toContain("第 2 次模型回复");
    expect(capturedPromptJson).toContain("今晚换个口味看合家欢动画");
    expect(capturedPromptJson).not.toContain("攻壳机动队");
    expect(capturedPromptJson).not.toContain("/new");
    expect(capturedPromptJson).not.toContain("/status");

    // 5. `/retry` when last turn already succeeded -> 0 LLM calls
    const retryAlreadyDone = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: trackingModel,
      input: {
        channel: "telegram",
        externalUserId: "tg_u1",
        externalMessageId: "tg_retry_noop",
        text: "/retry",
      },
    });
    expect(llmCallCount).toBe(2);
    expect(retryAlreadyDone.text).toContain("已正常回复完毕");

    // 6. Seed an unanswered user message in Segment 2 -> `/retry` re-runs it!
    await repo.appendMuseMessage({
      id: "ch_telegram_orphan_u1",
      accountId: ACCOUNT_ID,
      role: "user",
      partsJson: JSON.stringify([{ type: "text", text: "帮我查一下寻梦环游记" }]),
      channel: "telegram",
      createdAt: new Date(Date.now() + 5_000).toISOString(),
    });
    const retryRecovered = await runMuseChannelTurn({
      accountId: ACCOUNT_ID,
      repo,
      model: trackingModel,
      input: {
        channel: "telegram",
        externalUserId: "tg_u1",
        externalMessageId: "tg_retry_run",
        text: "/retry",
      },
    });
    expect(llmCallCount).toBe(3);
    expect(retryRecovered.text).toContain("第 3 次模型回复");
    expect(capturedPromptJson).toContain("帮我查一下寻梦环游记");
  });
});
