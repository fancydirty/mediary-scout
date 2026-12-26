import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const hooks = vi.hoisted(() => ({
  accountId: "acct_default",
  canManageCinema: vi.fn(async (_accountId: string, _repo?: unknown) => true),
  sendTestMessage: vi.fn(async () => undefined),
  startWeixinQrLogin: vi.fn(),
  pollWeixinQrStatus: vi.fn(),
  createWeixinQrSession: vi.fn(),
  getWeixinQrSessionForAccount: vi.fn(),
  claimAndPersistWeixinBinding: vi.fn(),
  completeWeixinQrSession: vi.fn(),
  releaseWeixinQrSessionClaim: vi.fn(),
  setAccountSetting: vi.fn(async () => undefined),
  setAccountSettingsBatch: vi.fn(async () => undefined),
  compareAndSetAccountSettingsBatch: vi.fn(async () => true),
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
  config: {
    credentials: {
      botToken: "SUPER_SECRET_WX_TOKEN_999",
      accountId: "wx_bot_account_777",
      ownerUserId: "wx_owner_secret_888",
      baseUrl: "https://ilinkai.weixin.qq.com",
    } as { botToken: string; accountId: string; ownerUserId: string; baseUrl: string } | null,
    enabled: true,
    syncBuf: "buf_1",
    allowFrom: ["wx_owner_secret_888"],
    contextTokens: {
      wx_owner_secret_888: { token: "ctx_secret_1", updatedAt: "2026-12-01T00:00:00.000Z" },
    } as Record<string, { token: string; updatedAt: string }>,
    status: { state: "stopped" as const },
  },
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn(async () => undefined) };
});

vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn(async () => "data:image/png;base64,FAKEQR") },
}));

vi.mock("@media-track/workflow", () => ({
  WeixinMuseBot: class {
    sendTestMessage() {
      return hooks.sendTestMessage();
    }
  },
  startWeixinQrLogin: (...args: unknown[]) => hooks.startWeixinQrLogin(...args),
  pollWeixinQrStatus: (...args: unknown[]) => hooks.pollWeixinQrStatus(...args),
}));

vi.mock("../../../../lib/channel-supervisor", () => ({
  withAccountChannelTransition: (
    accountId: string,
    channel: string,
    mutate: () => Promise<unknown>,
    options?: { afterReconcile?: (result: unknown, reconcileOutcome: "started" | "stopped") => Promise<void> },
  ) => hooks.withAccountChannelTransition(accountId, channel, mutate, options),
}));

vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../../lib/subtitle-api-auth", () => ({ isSameOriginMutation: () => true }));
vi.mock("../../../../lib/sync/access", () => ({
  canManageCinema: (accountId: string, repo?: unknown) => hooks.canManageCinema(accountId, repo),
}));

vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => hooks.accountId,
  getWorkflowRepository: () => ({
    setAccountSetting: hooks.setAccountSetting,
    setAccountSettingsBatch: hooks.setAccountSettingsBatch,
    compareAndSetAccountSettingsBatch: hooks.compareAndSetAccountSettingsBatch,
  }),
}));

vi.mock("../../../../lib/cue/channel-store", () => ({
  CHANNEL_WX_ALLOW_FROM_KEY: "channel_wx_allow_from",
  CHANNEL_WX_CONTEXT_TOKENS_KEY: "channel_wx_context_tokens",
  CHANNEL_WX_CREDENTIALS_KEY: "channel_wx_credentials",
  CHANNEL_WX_ENABLED_KEY: "channel_wx_enabled",
  CHANNEL_WX_STATUS_KEY: "channel_wx_status",
  CHANNEL_WX_SYNC_BUF_KEY: "channel_wx_sync_buf",
  getWeixinConfig: async () => hooks.config,
  maskSecretToken: (raw: string | null | undefined) => (raw ? `${raw.slice(0, 4)}••••${raw.slice(-4)}` : null),
}));

vi.mock("../../../../lib/cue/wechat-qr-sessions", () => ({
  createWeixinQrSession: (...args: unknown[]) => hooks.createWeixinQrSession(...args),
  getWeixinQrSessionForAccount: (...args: unknown[]) => hooks.getWeixinQrSessionForAccount(...args),
  claimAndPersistWeixinBinding: (...args: unknown[]) => hooks.claimAndPersistWeixinBinding(...args),
  completeWeixinQrSession: (...args: unknown[]) => hooks.completeWeixinQrSession(...args),
  releaseWeixinQrSessionClaim: (...args: unknown[]) => hooks.releaseWeixinQrSessionClaim(...args),
  deleteWeixinQrSession: vi.fn(),
  updateWeixinQrSessionBaseUrl: vi.fn(),
}));

import { DELETE as wxDelete, GET as wxGet, POST as wxPost } from "./route";
import { POST as wxQrStart } from "./qr/start/route";
import { POST as wxQrPoll } from "./qr/poll/route";

const sameOriginHeaders = {
  host: "localhost:3300",
  origin: "http://localhost:3300",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};

const wxPostReq = (body: Record<string, unknown>) =>
  new NextRequest("http://localhost:3300/api/channels/wechat", {
    method: "POST",
    headers: sameOriginHeaders,
    body: JSON.stringify(body),
  });

const wxDeleteReq = () =>
  new NextRequest("http://localhost:3300/api/channels/wechat", {
    method: "DELETE",
    headers: sameOriginHeaders,
  });

const wxQrStartReq = () =>
  new NextRequest("http://localhost:3300/api/channels/wechat/qr/start", {
    method: "POST",
    headers: sameOriginHeaders,
  });

const wxQrPollReq = (body: Record<string, unknown>) =>
  new NextRequest("http://localhost:3300/api/channels/wechat/qr/poll", {
    method: "POST",
    headers: sameOriginHeaders,
    body: JSON.stringify(body),
  });

describe("WeChat channel & QR routes cinema-host access enforcement", () => {
  beforeEach(() => {
    hooks.accountId = "acct_default";
    hooks.canManageCinema.mockReset();
    hooks.canManageCinema.mockResolvedValue(true);
    hooks.sendTestMessage.mockReset();
    hooks.startWeixinQrLogin.mockReset();
    hooks.pollWeixinQrStatus.mockReset();
    hooks.createWeixinQrSession.mockReset();
    hooks.getWeixinQrSessionForAccount.mockReset();
    hooks.claimAndPersistWeixinBinding.mockReset();
    hooks.completeWeixinQrSession.mockReset();
    hooks.releaseWeixinQrSessionClaim.mockReset();
    hooks.setAccountSetting.mockClear();
    hooks.setAccountSettingsBatch.mockClear();
    hooks.withAccountChannelTransition.mockClear();
  });

  it("returns 401 before checking canManageCinema when unauthenticated across all WeChat endpoints", async () => {
    hooks.accountId = "acct_unauthenticated";
    hooks.canManageCinema.mockResolvedValue(false);

    expect((await wxGet()).status).toBe(401);
    expect((await wxPost(wxPostReq({ action: "toggle", enabled: true }))).status).toBe(401);
    expect((await wxDelete(wxDeleteReq())).status).toBe(401);
    expect((await wxQrStart(wxQrStartReq())).status).toBe(401);
    expect((await wxQrPoll(wxQrPollReq({ sessionId: "sess_1" }))).status).toBe(401);
    expect(hooks.canManageCinema).not.toHaveBeenCalled();
  });

  it("forbids non-host devices on GET/POST/DELETE/QR start/QR poll with 403 Chinese notice and zero credential leakage", async () => {
    hooks.canManageCinema.mockResolvedValue(false);

    const getRes = await wxGet();
    expect(getRes.status).toBe(403);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    const getText = await getRes.text();
    expect(getText).toContain("影院主机");
    expect(getText).not.toContain("SUPER_SECRET_WX_TOKEN");
    expect(getText).not.toContain("wx_owner");
    expect(getText).not.toContain("wx_bot");
    expect(getText).not.toContain("ownerUserIdMask");
    expect(getText).not.toContain("botAccountMask");

    const toggleRes = await wxPost(wxPostReq({ action: "toggle", enabled: false }));
    expect(toggleRes.status).toBe(403);
    expect((await toggleRes.json()).error).toContain("影院主机");

    const testRes = await wxPost(wxPostReq({ action: "test" }));
    expect(testRes.status).toBe(403);
    expect((await testRes.json()).error).toContain("影院主机");

    const delRes = await wxDelete(wxDeleteReq());
    expect(delRes.status).toBe(403);
    expect((await delRes.json()).error).toContain("影院主机");

    const qrStartRes = await wxQrStart(wxQrStartReq());
    expect(qrStartRes.status).toBe(403);
    expect((await qrStartRes.json()).error).toContain("影院主机");

    const qrPollRes = await wxQrPoll(wxQrPollReq({ sessionId: "sess_1" }));
    expect(qrPollRes.status).toBe(403);
    expect((await qrPollRes.json()).error).toContain("影院主机");

    expect(hooks.sendTestMessage).not.toHaveBeenCalled();
    expect(hooks.startWeixinQrLogin).not.toHaveBeenCalled();
    expect(hooks.pollWeixinQrStatus).not.toHaveBeenCalled();
    expect(hooks.createWeixinQrSession).not.toHaveBeenCalled();
    expect(hooks.getWeixinQrSessionForAccount).not.toHaveBeenCalled();
    expect(hooks.claimAndPersistWeixinBinding).not.toHaveBeenCalled();
    expect(hooks.setAccountSetting).not.toHaveBeenCalled();
    expect(hooks.setAccountSettingsBatch).not.toHaveBeenCalled();
    expect(hooks.withAccountChannelTransition).not.toHaveBeenCalled();
  });

  it("allows cinema host on GET/POST/QR start and prevents mid-poll demotion from persisting WeChat credentials", async () => {
    const getRes = await wxGet();
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.bound).toBe(true);
    expect(JSON.stringify(body)).not.toContain("SUPER_SECRET_WX_TOKEN_999");

    hooks.startWeixinQrLogin.mockResolvedValue({
      qrcode: "qr_1",
      qrcodeUrl: "https://weixin.qq.com/x/1",
      baseUrl: "https://ilinkai.weixin.qq.com",
    });
    hooks.createWeixinQrSession.mockResolvedValue({
      sessionId: "sess_1",
      expiresAt: Date.now() + 60_000,
    });
    const startRes = await wxQrStart(wxQrStartReq());
    expect(startRes.status).toBe(200);
    expect((await startRes.json()).sessionId).toBe("sess_1");

    // Simulate demotion occurring during the 12s pollWeixinQrStatus call
    hooks.canManageCinema.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    hooks.getWeixinQrSessionForAccount.mockResolvedValue({
      sessionId: "sess_1",
      qrcode: "qr_1",
      currentBaseUrl: "https://ilinkai.weixin.qq.com",
      state: "pending",
    });
    hooks.pollWeixinQrStatus.mockResolvedValue({
      status: "confirmed",
      credentials: {
        botToken: "NEW_WX_TOKEN",
        accountId: "new_bot",
        ownerUserId: "new_owner",
        baseUrl: "https://ilinkai.weixin.qq.com",
      },
    });

    const pollRes = await wxQrPoll(wxQrPollReq({ sessionId: "sess_1" }));
    expect(pollRes.status).toBe(403);
    expect((await pollRes.json()).error).toContain("影院主机");
    expect(hooks.claimAndPersistWeixinBinding).not.toHaveBeenCalled();
    expect(hooks.completeWeixinQrSession).not.toHaveBeenCalled();
  });

  it("reports distinct failure notices when binding persisted but start fails vs channel started but session finalize fails", async () => {
    const pendingSession = {
      sessionId: "sess_2",
      qrcode: "qr_2",
      currentBaseUrl: "https://ilinkai.weixin.qq.com",
      state: "pending",
    };
    const confirmedPoll = {
      status: "confirmed",
      credentials: {
        botToken: "NEW_WX_TOKEN_2",
        accountId: "new_bot_2",
        ownerUserId: "new_owner_2",
        baseUrl: "https://ilinkai.weixin.qq.com",
      },
    };
    hooks.getWeixinQrSessionForAccount.mockResolvedValue(pendingSession);
    hooks.pollWeixinQrStatus.mockResolvedValue(confirmedPoll);
    hooks.claimAndPersistWeixinBinding.mockResolvedValue({ status: "claimed", claimToken: "claim_tok_1" });

    // Branch 1: binding persisted, but runner reconciliation did not start.
    hooks.withAccountChannelTransition.mockImplementationOnce(async (_acct, _ch, mutate, options) => {
      const res = await mutate();
      if (options?.afterReconcile) await options.afterReconcile(res, "stopped");
      return res;
    });
    const failedStartRes = await wxQrPoll(wxQrPollReq({ sessionId: "sess_2" }));
    expect(failedStartRes.status).toBe(502);
    expect((await failedStartRes.json()).error).toBe(
      "微信绑定已保存，但通道未能成功启动，请刷新设置页确认绑定状态。",
    );
    expect(hooks.releaseWeixinQrSessionClaim).toHaveBeenCalledWith(
      "sess_2",
      "acct_default",
      "claim_tok_1",
      expect.anything(),
    );

    // Branch 2: channel started, but completeWeixinQrSession failed.
    hooks.releaseWeixinQrSessionClaim.mockClear();
    hooks.completeWeixinQrSession.mockResolvedValueOnce(false);
    const failedFinalizeRes = await wxQrPoll(wxQrPollReq({ sessionId: "sess_2" }));
    expect(failedFinalizeRes.status).toBe(502);
    expect((await failedFinalizeRes.json()).error).toBe(
      "微信通道已启动，但扫码会话状态未能安全完成，请刷新设置页确认绑定状态。",
    );
    expect(hooks.releaseWeixinQrSessionClaim).not.toHaveBeenCalled();
  });
});
