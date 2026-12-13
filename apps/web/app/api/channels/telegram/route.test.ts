import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const hooks = vi.hoisted(() => ({
  accountId: "acct_default",
  canManageCinema: vi.fn(async (_accountId: string, _repo?: unknown) => true),
  validateBotToken: vi.fn(),
  sendTestMessage: vi.fn(),
  reloadChannel: vi.fn(),
  setAccountSetting: vi.fn(async () => undefined),
  setAccountSettingsBatch: vi.fn(async () => undefined),
  approveTelegramPairingCode: vi.fn(async (..._args: unknown[]) => ({ ok: true as const, userId: "777001" })),
  rejectTelegramPairingCode: vi.fn(async (..._args: unknown[]) => true),
  removeTelegramAllowedUser: vi.fn(async (..._args: unknown[]) => true),
  config: {
    token: "",
    apiRoot: "",
    enabled: false,
    allowFrom: [] as string[],
    pendingPairings: [] as Array<{ code: string; userId: string; createdAt: string; expiresAt: string }>,
    status: { state: "stopped" as const, botUsername: undefined as string | undefined },
  },
  tokens: [] as string[],
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn(async () => undefined) };
});
vi.mock("@media-track/workflow", () => ({
  TelegramMuseBot: class {
    token: string;
    constructor(options: { token: string }) {
      this.token = options.token;
      hooks.tokens.push(options.token);
    }
    validateBotToken() {
      return hooks.validateBotToken();
    }
    sendTestMessage(userId: string, text?: string) {
      return hooks.sendTestMessage(userId, text);
    }
  },
}));
vi.mock("../../../../lib/channel-supervisor", () => ({ reloadChannel: hooks.reloadChannel }));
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
  }),
}));
vi.mock("../../../../lib/llm-endpoint-guard", () => ({
  resolveSafeTelegramApiRoot: async () => ({ ok: true, apiRoot: undefined, fetchImpl: undefined }),
  sameLlmOrigin: () => true,
}));
vi.mock("../../../../lib/cue/channel-store", () => ({
  CHANNEL_TG_ALLOW_FROM_KEY: "channel_tg_allow_from",
  CHANNEL_TG_API_ROOT_KEY: "channel_tg_api_root",
  CHANNEL_TG_BOT_TOKEN_KEY: "channel_tg_bot_token",
  CHANNEL_TG_ENABLED_KEY: "channel_tg_enabled",
  CHANNEL_TG_PAIRING_PENDING_KEY: "channel_tg_pairing_pending",
  CHANNEL_TG_STATUS_KEY: "channel_tg_status",
  getTelegramConfig: async () => hooks.config,
  maskSecretToken: (raw: string | null | undefined) => (raw ? `${raw.slice(0, 4)}••••${raw.slice(-4)}` : null),
  setTelegramStatus: async () => undefined,
  approveTelegramPairingCode: (...args: unknown[]) => hooks.approveTelegramPairingCode(...args),
  rejectTelegramPairingCode: (...args: unknown[]) => hooks.rejectTelegramPairingCode(...args),
  removeTelegramAllowedUser: (...args: unknown[]) => hooks.removeTelegramAllowedUser(...args),
}));

import { DELETE, GET, POST } from "./route";

const postJson = (body: Record<string, unknown>) =>
  new NextRequest("http://localhost:3300/api/channels/telegram", {
    method: "POST",
    headers: {
      host: "localhost:3300",
      origin: "http://localhost:3300",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

const request = (token: string) => postJson({ action: "save", token });

const deleteReq = () =>
  new NextRequest("http://localhost:3300/api/channels/telegram", {
    method: "DELETE",
    headers: {
      host: "localhost:3300",
      origin: "http://localhost:3300",
      "sec-fetch-site": "same-origin",
    },
  });

describe("Telegram token validation & cinema-host access in /api/channels/telegram", () => {
  beforeEach(() => {
    hooks.accountId = "acct_default";
    hooks.canManageCinema.mockReset();
    hooks.canManageCinema.mockResolvedValue(true);
    hooks.validateBotToken.mockReset();
    hooks.sendTestMessage.mockReset();
    hooks.reloadChannel.mockReset();
    hooks.setAccountSetting.mockClear();
    hooks.setAccountSettingsBatch.mockClear();
    hooks.approveTelegramPairingCode.mockClear();
    hooks.rejectTelegramPairingCode.mockClear();
    hooks.removeTelegramAllowedUser.mockClear();
    hooks.config = {
      token: "",
      apiRoot: "",
      enabled: false,
      allowFrom: [],
      pendingPairings: [],
      status: { state: "stopped", botUsername: undefined },
    };
    hooks.tokens.length = 0;
  });

  it("rejects an incomplete numeric-id prefix before contacting Telegram getMe", async () => {
    const response = await POST(request("AAGAXABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789"));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("缺少冒号前的数字机器人 ID");
    expect(hooks.validateBotToken).not.toHaveBeenCalled();
  });

  it("extracts the full token from BotFather text before getMe and persistence", async () => {
    const token = "123456789:AAABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
    hooks.validateBotToken.mockResolvedValue({ ok: true, username: "mediary_test_bot" });
    const response = await POST(request(`Done! Use this token:\n${token}`));
    expect(response.status).toBe(200);
    expect(hooks.tokens[0]).toBe(token);
    expect(hooks.validateBotToken).toHaveBeenCalledOnce();
  });

  it("returns 401 before checking canManageCinema when unauthenticated", async () => {
    hooks.accountId = "acct_unauthenticated";
    hooks.canManageCinema.mockResolvedValue(false);

    expect((await GET()).status).toBe(401);
    expect((await POST(postJson({ action: "toggle", enabled: true }))).status).toBe(401);
    expect((await DELETE(deleteReq())).status).toBe(401);
    expect(hooks.canManageCinema).not.toHaveBeenCalled();
  });

  it("forbids non-host devices on GET/POST/DELETE with 403 Chinese notice and zero credential leakage", async () => {
    hooks.canManageCinema.mockResolvedValue(false);
    hooks.config = {
      token: "987654321:SUPER_SECRET_BOT_TOKEN_XYZ",
      apiRoot: "https://private-tg-relay.example.com",
      enabled: true,
      allowFrom: ["777001"],
      pendingPairings: [
        {
          code: "PAIR9999",
          userId: "888002",
          createdAt: "2026-12-01T00:00:00.000Z",
          expiresAt: "2026-12-31T00:00:00.000Z",
        },
      ],
      status: { state: "stopped", botUsername: "secret_home_bot" },
    };

    const getRes = await GET();
    expect(getRes.status).toBe(403);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    const getText = await getRes.text();
    expect(getText).toContain("影院主机");
    expect(getText).not.toContain("9876");
    expect(getText).not.toContain("SUPER_SECRET");
    expect(getText).not.toContain("private-tg-relay.example.com");
    expect(getText).not.toContain("777001");
    expect(getText).not.toContain("PAIR9999");
    expect(getText).not.toContain("secret_home_bot");

    const actions: Array<Record<string, unknown>> = [
      { action: "save", token: "123456789:AAABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789" },
      { action: "toggle", enabled: true },
      { action: "approve_pairing", code: "PAIR9999" },
      { action: "reject_pairing", code: "PAIR9999" },
      { action: "remove_allowed", userId: "777001" },
      { action: "test", userId: "777001" },
    ];
    for (const payload of actions) {
      const res = await POST(postJson(payload));
      expect(res.status, `action=${String(payload.action)}`).toBe(403);
      expect((await res.json()).error).toContain("影院主机");
    }

    const delRes = await DELETE(deleteReq());
    expect(delRes.status).toBe(403);
    expect((await delRes.json()).error).toContain("影院主机");

    expect(hooks.validateBotToken).not.toHaveBeenCalled();
    expect(hooks.sendTestMessage).not.toHaveBeenCalled();
    expect(hooks.setAccountSetting).not.toHaveBeenCalled();
    expect(hooks.setAccountSettingsBatch).not.toHaveBeenCalled();
    expect(hooks.approveTelegramPairingCode).not.toHaveBeenCalled();
    expect(hooks.rejectTelegramPairingCode).not.toHaveBeenCalled();
    expect(hooks.removeTelegramAllowedUser).not.toHaveBeenCalled();
    expect(hooks.reloadChannel).not.toHaveBeenCalled();
  });

  it("re-checks canManageCinema after slow getMe probe so mid-request demotion cannot persist credentials", async () => {
    const token = "123456789:AAABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
    hooks.canManageCinema.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    hooks.validateBotToken.mockResolvedValue({ ok: true, username: "mediary_test_bot" });

    const res = await POST(request(token));
    expect(res.status).toBe(403);
    expect(hooks.setAccountSettingsBatch).not.toHaveBeenCalled();
    expect(hooks.setAccountSetting).not.toHaveBeenCalled();
    expect(hooks.reloadChannel).not.toHaveBeenCalled();
  });
});
