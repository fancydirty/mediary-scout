import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

const hooks = vi.hoisted(() => ({
  repo: null as InMemoryWorkflowRepository | null,
  tgInstances: [] as Array<{
    token: string;
    apiRoot: string | undefined;
    started: boolean;
    stopped: boolean;
    active: boolean;
  }>,
  wxInstances: [] as Array<{
    botToken: string;
    ownerUserId: string;
    started: boolean;
    stopped: boolean;
    active: boolean;
  }>,
}));

vi.mock("./demo-mode", () => ({
  isDemoMode: () => false,
}));

vi.mock("./workflow-runtime", () => ({
  getWorkflowRepository: () => hooks.repo!,
  getLocalTmdbImageCache: () => ({ getOrFetch: async () => ({ kind: "miss" }) }),
}));

vi.mock("./llm-endpoint-guard", () => ({
  resolveSafeTelegramApiRoot: async (raw?: string) => ({
    ok: true,
    apiRoot: raw?.trim() || undefined,
    fetchImpl: undefined,
  }),
}));

vi.mock("@media-track/workflow", async () => {
  const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
  class FakeTelegramMuseBot {
    private readonly record: (typeof hooks.tgInstances)[number];
    constructor(options: { token: string; apiRoot?: string | undefined }) {
      this.record = {
        token: options.token,
        apiRoot: options.apiRoot,
        started: false,
        stopped: false,
        active: false,
      };
      hooks.tgInstances.push(this.record);
    }
    start() {
      this.record.started = true;
      this.record.active = true;
    }
    async stop() {
      this.record.stopped = true;
      this.record.active = false;
    }
    isActive() {
      return this.record.active;
    }
  }
  class FakeWeixinMuseBot {
    private readonly record: (typeof hooks.wxInstances)[number];
    constructor(options: { credentials: { botToken: string; ownerUserId: string } }) {
      this.record = {
        botToken: options.credentials.botToken,
        ownerUserId: options.credentials.ownerUserId,
        started: false,
        stopped: false,
        active: false,
      };
      hooks.wxInstances.push(this.record);
    }
    start() {
      this.record.started = true;
      this.record.active = true;
    }
    async stop() {
      this.record.stopped = true;
      this.record.active = false;
    }
    isActive() {
      return this.record.active;
    }
  }
  return {
    ...actual,
    TelegramMuseBot: FakeTelegramMuseBot,
    WeixinMuseBot: FakeWeixinMuseBot,
  };
});

import {
  CHANNEL_TG_ALLOW_FROM_KEY,
  CHANNEL_TG_API_ROOT_KEY,
  CHANNEL_TG_BOT_TOKEN_KEY,
  CHANNEL_TG_ENABLED_KEY,
  CHANNEL_TG_STATUS_KEY,
  CHANNEL_WX_ALLOW_FROM_KEY,
  CHANNEL_WX_CONTEXT_TOKENS_KEY,
  CHANNEL_WX_CREDENTIALS_KEY,
  CHANNEL_WX_ENABLED_KEY,
  CHANNEL_WX_STATUS_KEY,
  CHANNEL_WX_SYNC_BUF_KEY,
  getTelegramConfig,
  getWeixinConfig,
} from "./cue/channel-store";
import {
  getActiveChannelCountForTests,
  reconcileCinemaChannels,
  startChannelSupervisor,
  stopAllChannels,
} from "./channel-supervisor";
import { clearUpdateHold } from "./update-hold";

const SUPERVISOR_KEY = Symbol.for("mediary-scout.channel-supervisor");

function resetSupervisorBootState() {
  const store = globalThis as typeof globalThis & {
    [SUPERVISOR_KEY]?: {
      started: boolean;
      holdWatcher: ReturnType<typeof setInterval> | null;
    };
  };
  const state = store[SUPERVISOR_KEY];
  if (state) {
    if (state.holdWatcher) {
      clearInterval(state.holdWatcher);
      state.holdWatcher = null;
    }
    state.started = false;
  }
}

async function setCinemaRoleConfig(
  repo: InMemoryWorkflowRepository,
  accountId: string,
  role: "standalone" | "host" | "standby" | "viewer" | "quarantined",
) {
  if (role === "standalone") {
    await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, "");
    return;
  }
  if (role === "host") {
    await repo.setAccountSetting(
      accountId,
      SYNC_LOCAL_CONFIG_KEY,
      JSON.stringify({
        enabled: true,
        role: "primary",
        deviceId: "dev_self",
        cinema: { hostId: "dev_self", standbyIds: ["dev_standby"], rev: 1 },
      }),
    );
    return;
  }
  if (role === "standby") {
    await repo.setAccountSetting(
      accountId,
      SYNC_LOCAL_CONFIG_KEY,
      JSON.stringify({
        enabled: true,
        role: "primary",
        deviceId: "dev_self",
        cinema: { hostId: "dev_other_host", standbyIds: ["dev_self"], rev: 2 },
      }),
    );
    return;
  }
  if (role === "viewer") {
    await repo.setAccountSetting(
      accountId,
      SYNC_LOCAL_CONFIG_KEY,
      JSON.stringify({
        enabled: true,
        role: "follower",
        deviceId: "dev_self",
        cinema: { hostId: "dev_other_host", standbyIds: [], rev: 3 },
      }),
    );
    return;
  }
  await repo.setAccountSetting(
    accountId,
    SYNC_LOCAL_CONFIG_KEY,
    JSON.stringify({
      enabled: false,
      role: "follower",
      deviceId: "",
      evictionNotice: { kind: "evicted", byLabel: "主机", at: "2026-12-13T00:00:00.000Z", quarantined: true },
    }),
  );
}

describe("channel-supervisor real repository & real sync/access cinema-host enforcement", () => {
  const ACCOUNT_ID = "acct_default";

  beforeEach(async () => {
    hooks.repo = new InMemoryWorkflowRepository();
    hooks.tgInstances.length = 0;
    hooks.wxInstances.length = 0;

    await hooks.repo.setAccountSetting(ACCOUNT_ID, CHANNEL_TG_BOT_TOKEN_KEY, "123456:TG_SECRET_TOKEN_KEEP");
    await hooks.repo.setAccountSetting(ACCOUNT_ID, CHANNEL_TG_API_ROOT_KEY, "https://tg-proxy.example.com");
    await hooks.repo.setAccountSetting(ACCOUNT_ID, CHANNEL_TG_ENABLED_KEY, "1");
    await hooks.repo.setAccountSetting(ACCOUNT_ID, CHANNEL_TG_ALLOW_FROM_KEY, JSON.stringify(["777001"]));
    await hooks.repo.setAccountSetting(
      ACCOUNT_ID,
      CHANNEL_TG_STATUS_KEY,
      JSON.stringify({ state: "running", botUsername: "cinema_bot" }),
    );

    await hooks.repo.setAccountSetting(
      ACCOUNT_ID,
      CHANNEL_WX_CREDENTIALS_KEY,
      JSON.stringify({
        botToken: "WX_SECRET_TOKEN_KEEP",
        accountId: "wx_bot_1",
        ownerUserId: "wx_owner_1",
        baseUrl: "https://ilinkai.weixin.qq.com",
      }),
    );
    await hooks.repo.setAccountSetting(ACCOUNT_ID, CHANNEL_WX_ENABLED_KEY, "1");
    await hooks.repo.setAccountSetting(ACCOUNT_ID, CHANNEL_WX_ALLOW_FROM_KEY, JSON.stringify(["wx_owner_1"]));
    await hooks.repo.setAccountSetting(ACCOUNT_ID, CHANNEL_WX_SYNC_BUF_KEY, "sync_cursor_abc");
    await hooks.repo.setAccountSetting(
      ACCOUNT_ID,
      CHANNEL_WX_CONTEXT_TOKENS_KEY,
      JSON.stringify({ wx_owner_1: { token: "ctx_keep", updatedAt: "2026-12-01T00:00:00.000Z" } }),
    );
    await hooks.repo.setAccountSetting(ACCOUNT_ID, CHANNEL_WX_STATUS_KEY, JSON.stringify({ state: "running" }));
  });

  afterEach(async () => {
    clearUpdateHold();
    await stopAllChannels();
    resetSupervisorBootState();
  });

  it("stops pollers on standby/viewer/quarantined WITHOUT deleting persisted settings, and restores with original config on host/standalone", async () => {
    // 1. Standalone device starts both channels
    await setCinemaRoleConfig(hooks.repo!, ACCOUNT_ID, "standalone");
    await reconcileCinemaChannels(ACCOUNT_ID);
    expect(getActiveChannelCountForTests()).toBe(2);
    expect(hooks.tgInstances).toHaveLength(1);
    expect(hooks.tgInstances[0]).toMatchObject({
      token: "123456:TG_SECRET_TOKEN_KEEP",
      apiRoot: "https://tg-proxy.example.com",
      started: true,
      stopped: false,
    });
    expect(hooks.wxInstances).toHaveLength(1);
    expect(hooks.wxInstances[0]).toMatchObject({
      botToken: "WX_SECRET_TOKEN_KEEP",
      ownerUserId: "wx_owner_1",
      started: true,
      stopped: false,
    });

    // 2. Becoming official host while already running does NOT restart live bots
    await setCinemaRoleConfig(hooks.repo!, ACCOUNT_ID, "host");
    await reconcileCinemaChannels(ACCOUNT_ID);
    expect(hooks.tgInstances).toHaveLength(1);
    expect(hooks.wxInstances).toHaveLength(1);
    expect(hooks.tgInstances[0]!.stopped).toBe(false);
    expect(hooks.wxInstances[0]!.stopped).toBe(false);

    // 3. Demote to authorized standby -> stops both pollers, preserves ALL settings
    await setCinemaRoleConfig(hooks.repo!, ACCOUNT_ID, "standby");
    await reconcileCinemaChannels(ACCOUNT_ID);
    expect(getActiveChannelCountForTests()).toBe(0);
    expect(hooks.tgInstances[0]!.stopped).toBe(true);
    expect(hooks.wxInstances[0]!.stopped).toBe(true);

    const tgAfterDemote = await getTelegramConfig(hooks.repo!, ACCOUNT_ID);
    expect(tgAfterDemote.token).toBe("123456:TG_SECRET_TOKEN_KEEP");
    expect(tgAfterDemote.apiRoot).toBe("https://tg-proxy.example.com");
    expect(tgAfterDemote.enabled).toBe(true);
    expect(tgAfterDemote.allowFrom).toEqual(["777001"]);
    expect(tgAfterDemote.status).toMatchObject({ state: "stopped", botUsername: "cinema_bot" });

    const wxAfterDemote = await getWeixinConfig(hooks.repo!, ACCOUNT_ID);
    expect(wxAfterDemote.credentials?.botToken).toBe("WX_SECRET_TOKEN_KEEP");
    expect(wxAfterDemote.enabled).toBe(true);
    expect(wxAfterDemote.allowFrom).toEqual(["wx_owner_1"]);
    expect(wxAfterDemote.syncBuf).toBe("sync_cursor_abc");
    expect(wxAfterDemote.contextTokens.wx_owner_1?.token).toBe("ctx_keep");
    expect(wxAfterDemote.status).toMatchObject({ state: "stopped" });

    // 4. Viewer and evicted/quarantined devices also remain stopped
    for (const blockedRole of ["viewer", "quarantined"] as const) {
      await setCinemaRoleConfig(hooks.repo!, ACCOUNT_ID, blockedRole);
      await reconcileCinemaChannels(ACCOUNT_ID);
      expect(getActiveChannelCountForTests(), `role=${blockedRole}`).toBe(0);
    }

    // 5. Restore back to official cinema host -> resumes with exact original config
    await setCinemaRoleConfig(hooks.repo!, ACCOUNT_ID, "host");
    await reconcileCinemaChannels(ACCOUNT_ID);
    expect(getActiveChannelCountForTests()).toBe(2);
    expect(hooks.tgInstances).toHaveLength(2);
    expect(hooks.tgInstances[1]).toMatchObject({
      token: "123456:TG_SECRET_TOKEN_KEEP",
      apiRoot: "https://tg-proxy.example.com",
      started: true,
      stopped: false,
    });
    expect(hooks.wxInstances).toHaveLength(2);
    expect(hooks.wxInstances[1]).toMatchObject({
      botToken: "WX_SECRET_TOKEN_KEEP",
      ownerUserId: "wx_owner_1",
      started: true,
      stopped: false,
    });
  });

  it("respects user-paused channel (enabled=0) when promoted back to host", async () => {
    await hooks.repo!.setAccountSetting(ACCOUNT_ID, CHANNEL_TG_ENABLED_KEY, "0");
    await setCinemaRoleConfig(hooks.repo!, ACCOUNT_ID, "viewer");
    await reconcileCinemaChannels(ACCOUNT_ID);
    expect(getActiveChannelCountForTests()).toBe(0);

    await setCinemaRoleConfig(hooks.repo!, ACCOUNT_ID, "host");
    await reconcileCinemaChannels(ACCOUNT_ID);
    expect(hooks.tgInstances).toHaveLength(0);
    expect(hooks.wxInstances).toHaveLength(1);
    expect(getActiveChannelCountForTests()).toBe(1);
  });

  it("verifies real canManageCinema during startChannelSupervisor() boot and skips standby/viewer/quarantined accounts", async () => {
    await setCinemaRoleConfig(hooks.repo!, ACCOUNT_ID, "standby");
    startChannelSupervisor();
    // Wait for async bootstrap IIFE to settle
    await new Promise((r) => setTimeout(r, 30));

    expect(hooks.tgInstances).toHaveLength(0);
    expect(hooks.wxInstances).toHaveLength(0);
    expect(getActiveChannelCountForTests()).toBe(0);
    expect((await getTelegramConfig(hooks.repo!, ACCOUNT_ID)).status.state).toBe("stopped");
    expect((await getWeixinConfig(hooks.repo!, ACCOUNT_ID)).status.state).toBe("stopped");
  });
});
