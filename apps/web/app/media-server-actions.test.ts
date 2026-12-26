import { describe, expect, it, vi } from "vitest";

const state = {
  demo: false,
  isOwner: true,
  accountId: "acct_default",
  settings: new Map<string, string>(),
  failBatch: false,
  onBeforeGuardedCommit: null as null | (() => void),
};

vi.mock("../lib/demo-mode", () => ({
  isDemoMode: () => state.demo,
  assertNotDemo: () => {
    if (state.demo) throw new Error("demo mode");
  },
}));

vi.mock("../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: async () => state.isOwner,
}));

vi.mock("../lib/workflow-runtime", () => ({
  requireAuthenticatedAccountId: async () => {
    if (state.accountId === "acct_unauthenticated") {
      throw new Error("未登录");
    }
    return state.accountId;
  },
  getAccountScopedSettings: (accountId: string) => ({
    getSetting: async (key: string) => state.settings.get(`${accountId}:${key}`) ?? null,
  }),
  getWorkflowRepository: () => ({
    getAccountSetting: async (accountId: string, key: string) =>
      state.settings.get(`${accountId}:${key}`) ?? null,
    setAccountSettingsBatch: async (accountId: string, entries: { key: string; value: string }[]) => {
      if (state.failBatch) throw new Error("private-token");
      for (const { key, value } of entries) state.settings.set(accountId + ":" + key, value);
    },
    compareAndSetAccountSettingsGuarded: async (
      accountId: string,
      guards: ReadonlyArray<{ key: string; expectedValue: string | null }>,
      entries: ReadonlyArray<{ key: string; value: string }>,
    ) => {
      state.onBeforeGuardedCommit?.();
      for (const guard of guards) {
        const current = state.settings.get(`${accountId}:${guard.key}`) ?? null;
        if (current !== guard.expectedValue) return false;
      }
      if (state.failBatch) throw new Error("private-token");
      for (const { key, value } of entries) state.settings.set(accountId + ":" + key, value);
      return true;
    },
    setAccountSetting: async (accountId: string, key: string, value: string) => {
      state.settings.set(`${accountId}:${key}`, value);
    },
  }),
}));

import {
  clearMediaServerChannelAction,
  saveMediaServerSettingsAction,
  testMediaServerRefreshAction,
} from "./actions";

describe("media server settings actions (owner-gated)", () => {
  it("denies non-owner accounts with zero writes and zero outbound requests", async () => {
    state.demo = false;
    state.isOwner = false;
    state.accountId = "acct_bob";
    state.settings.clear();

    const saveRes = await saveMediaServerSettingsAction({
      embyUrl: "http://192.168.1.2:8096",
      embyApiKey: "abc",
    });
    expect(saveRes.success).toBe(false);
    expect(saveRes.message).toContain("请先登录");
    expect(state.settings.size).toBe(0);

    const testRes = await testMediaServerRefreshAction({
      embyUrl: "http://127.0.0.1:9",
      embyApiKey: "abc",
    });
    expect(testRes.success).toBe(false);
    expect(testRes.message).toContain("请先登录");
  });

  it("requires an API key / token when saving a new server URL, preserves existing key on blank, and clears cleanly", async () => {
    state.demo = false;
    state.isOwner = true;
    state.accountId = "acct_default";
    state.settings.clear();

    const missingKey = await saveMediaServerSettingsAction({
      embyUrl: "http://192.168.100.1:8096/",
    });
    expect(missingKey.success).toBe(false);
    expect(missingKey.message).toContain("Emby");

    const ok = await saveMediaServerSettingsAction({
      embyUrl: "http://192.168.100.1:8096/",
      embyApiKey: "secret_token_1",
      delaySeconds: 15,
    });
    expect(ok).toEqual({ success: true });
    expect(state.settings.get("acct_default:media_server_emby_url")).toBe("http://192.168.100.1:8096");
    expect(state.settings.get("acct_default:media_server_emby_api_key")).toBe("secret_token_1");
    expect(state.settings.get("acct_default:media_server_refresh_delay_sec")).toBe("15");

    // Same-origin path update without retyping key keeps stored key
    const updateUrl = await saveMediaServerSettingsAction({
      embyUrl: "http://192.168.100.1:8096/emby/",
    });
    expect(updateUrl).toEqual({ success: true });
    expect(state.settings.get("acct_default:media_server_emby_url")).toBe("http://192.168.100.1:8096/emby");
    expect(state.settings.get("acct_default:media_server_emby_api_key")).toBe("secret_token_1");

    // Cross-origin host change without retyping key MUST be refused (prevents leaking stored key to another host)
    const crossOriginSave = await saveMediaServerSettingsAction({
      embyUrl: "http://192.168.100.2:8096/",
    });
    expect(crossOriginSave.success).toBe(false);
    expect(crossOriginSave.message).toContain("Emby");
    expect(state.settings.get("acct_default:media_server_emby_url")).toBe("http://192.168.100.1:8096/emby");

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const crossOriginTest = await testMediaServerRefreshAction({
        embyUrl: "http://192.168.100.2:8096/",
      });
      expect(crossOriginTest.success).toBe(false);
      expect(crossOriginTest.message).toContain("Emby");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    // Clearing Emby wipes both URL and key
    const cleared = await clearMediaServerChannelAction("emby");
    expect(cleared).toEqual({ success: true });
    expect(state.settings.get("acct_default:media_server_emby_url")).toBe("");
    expect(state.settings.get("acct_default:media_server_emby_api_key")).toBe("");
  });
});

it("rolls back the entire server, key and delay on failed save and failed clear", async () => {
  state.isOwner = true;
  state.settings.clear();
  await saveMediaServerSettingsAction({ embyUrl: "https://media.example", embyApiKey: "original", delaySeconds: 30 });
  const original = new Map(state.settings);
  state.failBatch = true;
  try {
    const save = await saveMediaServerSettingsAction({ embyUrl: "https://new.example", embyApiKey: "replacement", delaySeconds: 15 });
    expect(save.success).toBe(false);
    expect(save.message).not.toContain("private-token");
    expect(state.settings).toEqual(original);
    expect((await clearMediaServerChannelAction("emby")).success).toBe(false);
    expect(state.settings).toEqual(original);
  } finally { state.failBatch = false; }
});

it("tests only the selected service and reports a rejected HTTP response without overwriting saved state", async () => {
  state.isOwner = true;
  state.settings.clear();
  await saveMediaServerSettingsAction({
    embyUrl: "https://emby.example", embyApiKey: "saved", jellyfinUrl: "https://other.example", jellyfinApiKey: "other-key",
    webhookUrl: "https://notify.example/target?key=private",
  });
  const original = new Map(state.settings);
  const probe = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("private", { status: 502 }));
  try {
    const status = await testMediaServerRefreshAction({ embyUrl: "https://emby.example" }, "emby");
    expect(status.success).toBe(false);
    expect(status.message).toContain("502");
    expect(status.message).not.toContain("private");
    expect(probe.mock.calls.map(call => String(call[0]))).toEqual(["https://emby.example/Library/Refresh"]);
    expect(state.settings).toEqual(original);
  } finally { probe.mockRestore(); }
});

it("rejects stale media server saves that would pair URL A with a concurrently saved key B", async () => {
  state.isOwner = true;
  state.accountId = "acct_default";
  state.settings.clear();
  await saveMediaServerSettingsAction({ embyUrl: "https://a.example", embyApiKey: "key_a" });
  state.onBeforeGuardedCommit = () => {
    state.settings.set("acct_default:media_server_emby_url", "https://b.example");
    state.settings.set("acct_default:media_server_emby_api_key", "key_b");
    state.onBeforeGuardedCommit = null;
  };
  try {
    const stale = await saveMediaServerSettingsAction({ embyUrl: "https://a.example/emby" });
    expect(stale.success).toBe(false);
    expect(stale.message).toContain("已在别处更新");
    expect(state.settings.get("acct_default:media_server_emby_url")).toBe("https://b.example");
    expect(state.settings.get("acct_default:media_server_emby_api_key")).toBe("key_b");
  } finally {
    state.onBeforeGuardedCommit = null;
  }
});
