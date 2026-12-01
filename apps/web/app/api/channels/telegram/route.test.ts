import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const hooks = vi.hoisted(() => ({
  validateBotToken: vi.fn(),
  reloadChannel: vi.fn(),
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
  },
}));
vi.mock("../../../../lib/channel-supervisor", () => ({ reloadChannel: hooks.reloadChannel }));
vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../../lib/subtitle-api-auth", () => ({ isSameOriginMutation: () => true }));
vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => "acct_default",
  getWorkflowRepository: () => ({ setAccountSettingsBatch: async () => undefined }),
}));
vi.mock("../../../../lib/llm-endpoint-guard", () => ({
  resolveSafeTelegramApiRoot: async () => ({ ok: true, apiRoot: undefined, fetchImpl: undefined }),
  sameLlmOrigin: () => true,
}));
vi.mock("../../../../lib/muse/channel-store", () => ({
  CHANNEL_TG_ALLOW_FROM_KEY: "channel_tg_allow_from",
  CHANNEL_TG_API_ROOT_KEY: "channel_tg_api_root",
  CHANNEL_TG_BOT_TOKEN_KEY: "channel_tg_bot_token",
  CHANNEL_TG_ENABLED_KEY: "channel_tg_enabled",
  CHANNEL_TG_PAIRING_PENDING_KEY: "channel_tg_pairing_pending",
  CHANNEL_TG_STATUS_KEY: "channel_tg_status",
  getTelegramConfig: async () => ({
    token: "",
    apiRoot: "",
    enabled: false,
    allowFrom: [],
    pendingPairings: [],
    status: { state: "stopped" },
  }),
  maskSecretToken: () => null,
  setTelegramStatus: async () => undefined,
  approveTelegramPairingCode: vi.fn(),
  rejectTelegramPairingCode: vi.fn(),
  removeTelegramAllowedUser: vi.fn(),
}));

import { POST } from "./route";

const request = (token: string) => new NextRequest("http://localhost:3300/api/channels/telegram", {
  method: "POST",
  headers: {
    host: "localhost:3300",
    origin: "http://localhost:3300",
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  },
  body: JSON.stringify({ action: "save", token }),
});

describe("Telegram token validation in POST /api/channels/telegram", () => {
  beforeEach(() => {
    hooks.validateBotToken.mockReset();
    hooks.reloadChannel.mockReset();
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
});
