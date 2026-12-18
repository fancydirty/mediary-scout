import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_FALLBACK_CATALOG, FREE_LLM_PRESET } from "@media-track/workflow";
import { setLlmEndpointTestHooksForTests } from "../llm-endpoint-guard";

const accountSettings = new Map<string, string>();
const globalSettings = new Map<string, string>();
const accounts = new Map<string, { id: string; isOwner: boolean }>();
let disableBatchWrites = false;
let failOnSettingKey: string | null = null;
const writeOrder: Array<{ key: string; value: string }> = [];
const canManageCinema = vi.hoisted(() => vi.fn(async () => true));

vi.mock("../sync/access", () => ({
  CINEMA_MANAGED_MESSAGE: "由影院主机管理",
  canManageCinema,
}));

vi.mock("@media-track/workflow", async () => {
  const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
  return {
    ...actual,
    fetchDistilledModelCatalog: vi.fn(async () => BUILTIN_FALLBACK_CATALOG),
  };
});

vi.mock("../workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../workflow-runtime")>("../workflow-runtime");
  return {
    ...actual,
    getWorkflowRepository: () => {
      const baseRepo = {
        getAccountById: async (accountId: string) => accounts.get(accountId) ?? null,
        getAccountSetting: async (accountId: string, key: string) =>
          accountSettings.get(`${accountId}::${key}`) ?? null,
        setAccountSetting: async (accountId: string, key: string, value: string) => {
          writeOrder.push({ key, value });
          if (failOnSettingKey && key === failOnSettingKey) {
            throw new Error(`simulated failure writing ${key}`);
          }
          accountSettings.set(`${accountId}::${key}`, value);
        },
        setSetting: async (key: string, value: string) => {
          globalSettings.set(key, value);
        },
        getSetting: async (key: string) => globalSettings.get(key) ?? null,
        listConnectedStorages: async () => [],
      };
      if (disableBatchWrites) {
        return baseRepo;
      }
      return {
        ...baseRepo,
        setAccountSettingsBatch: async (
          accountId: string,
          updates: ReadonlyArray<{ key: string; value: string }>,
        ) => {
          for (const item of updates) {
            writeOrder.push({ key: item.key, value: item.value });
            accountSettings.set(`${accountId}::${item.key}`, item.value);
          }
        },
      };
    },
  };
});

import {
  getDailySweepTimes,
  LLM_API_KEY_SETTING_KEY,
  LLM_BASE_URL_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  PROWLARR_BASE_URL_SETTING_KEY,
  PROWLARR_API_KEY_SETTING_KEY,
} from "../workflow-runtime";
import { maskSecret, isMaskedPlaceholder, writeAgentConfig } from "./config-io";

describe("writeAgentConfig cinema permissions and legacy schedule writes", () => {
  const acct = "acct_default";
  const getSetting = async (key: string) => globalSettings.get(key) ?? null;

  beforeEach(() => {
    canManageCinema.mockResolvedValue(true);
    accountSettings.clear();
    globalSettings.clear();
    writeOrder.length = 0;
  });

  it.each([
    ["llm", { llm: { apiKey: "" } }],
    ["llm", { llm: null }],
    ["tmdbApiKey", { tmdbApiKey: "" }],
    ["prowlarr", { prowlarr: { baseURL: "" } }],
    ["push", { push: { webhook: "" } }],
    ["dailySweepTime", { dailySweepTime: "09:00" }],
    ["connectors", { connectors: [] }],
  ])("rejects restricted config %s before saving personal preferences", async (field, patch) => {
    canManageCinema.mockResolvedValue(false);
    expect(await writeAgentConfig(acct, { ...patch, selectionPreference: "fixture" } as Parameters<typeof writeAgentConfig>[1]))
      .toMatchObject({ ok: false, status: 403, field });
    expect(writeOrder).toEqual([]);
    expect(globalSettings.size).toBe(0);
  });

  it("migrates a legacy single slot to the effective plural setting", async () => {
    globalSettings.set("daily_sweep_time", "06:00");
    expect(await writeAgentConfig(acct, { dailySweepTime: "08:15" }))
      .toEqual({ ok: true, updated: ["dailySweepTime"] });
    expect(await getDailySweepTimes({ getSetting })).toEqual(["08:15"]);
    expect(globalSettings.get("daily_sweep_times")).toBe('["08:15"]');
  });

  it("updates the earliest slot and preserves other effective slots", async () => {
    globalSettings.set("daily_sweep_times", '["19:00","06:00","12:00"]');
    expect(await writeAgentConfig(acct, { dailySweepTime: "15:30" })).toMatchObject({ ok: true });
    expect(await getDailySweepTimes({ getSetting })).toEqual(["12:00", "15:30", "19:00"]);
  });

  it("refuses to drop a slot when the new time duplicates an existing slot", async () => {
    globalSettings.set("daily_sweep_times", '["06:00","12:00"]');
    expect(await writeAgentConfig(acct, { dailySweepTime: "12:00" }))
      .toMatchObject({ ok: false, field: "dailySweepTime" });
    expect(await getDailySweepTimes({ getSetting })).toEqual(["06:00", "12:00"]);
  });
});

describe("maskSecret", () => {
  it("masks a long secret keeping the last 4 chars", () => {
    expect(maskSecret("sk-abcdefghijklmnop")).toBe("***mnop");
  });

  it("fully masks a short secret", () => {
    expect(maskSecret("abc123")).toBe("***");
  });

  it("returns null for empty / whitespace / nullish", () => {
    expect(maskSecret(null)).toBeNull();
    expect(maskSecret(undefined)).toBeNull();
    expect(maskSecret("")).toBeNull();
    expect(maskSecret("   ")).toBeNull();
  });
});

describe("isMaskedPlaceholder", () => {
  it("detects a masked value being echoed back", () => {
    expect(isMaskedPlaceholder("***mnop")).toBe(true);
    expect(isMaskedPlaceholder("sk-***7f2a")).toBe(true);
    expect(isMaskedPlaceholder("***")).toBe(true);
  });

  it("passes a genuine new secret", () => {
    expect(isMaskedPlaceholder("sk-realkey123456")).toBe(false);
    expect(isMaskedPlaceholder("https://api.example.com")).toBe(false);
  });
});

describe("writeAgentConfig Prowlarr writes", () => {
  beforeEach(() => {
    accountSettings.clear();
    writeOrder.length = 0;
    disableBatchWrites = false;
  });

  it("binds a new key to its configured origin and refuses non-atomic writes", async () => {
    const baseURL = "https://prowlarr.example/prefix";
    const input = { prowlarr: { baseURL, apiKey: "fixture-key" } };
    expect(await writeAgentConfig("owner", input)).toEqual({ ok: true, updated: ["prowlarr.baseURL", "prowlarr.apiKey"] });
    expect(writeOrder).toEqual([
      { key: PROWLARR_BASE_URL_SETTING_KEY, value: baseURL },
      { key: PROWLARR_API_KEY_SETTING_KEY, value: JSON.stringify({ v: 1, origin: "https://prowlarr.example", baseURL, apiKey: "fixture-key" }) },
    ]);
    writeOrder.length = 0;
    disableBatchWrites = true;
    expect(await writeAgentConfig("owner", input)).toMatchObject({ ok: false, field: "prowlarr.baseURL" });
    expect(writeOrder).toEqual([]);
  });
});

describe("writeAgentConfig LLM security guards", () => {
  const acct = "acct_default";

  beforeEach(() => {
    accountSettings.clear();
    globalSettings.clear();
    accounts.clear();
    disableBatchWrites = false;
    failOnSettingKey = null;
    writeOrder.length = 0;
    setLlmEndpointTestHooksForTests({
      lookupImpl: async (host: string) => {
        if (host === "rebind-imds.evil.test") return [{ address: "169.254.169.254", family: 4 }];
        if (host === "rebind-lan.evil.test") return [{ address: "192.168.1.5", family: 4 }];
        return [{ address: "93.184.216.34", family: 4 }];
      },
    });
  });

  afterEach(() => {
    setLlmEndpointTestHooksForTests(null);
  });

  it("rejects cloud metadata / SSRF baseURLs before mutating any setting", async () => {
    accountSettings.set(`${acct}::${LLM_API_KEY_SETTING_KEY}`, "sk-secret-orig");

    for (const badUrl of [
      "http://169.254.169.254/latest/meta-data",
      "http://metadata.google.internal/v1",
      "http://100.100.100.200/v1",
      "ftp://api.example.com/v1",
    ]) {
      const res = await writeAgentConfig(acct, {
        llm: { baseURL: badUrl, modelId: "deepseek-flash" },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.field).toBe("llm.baseURL");
    }

    expect(accountSettings.get(`${acct}::${LLM_BASE_URL_SETTING_KEY}`)).toBeUndefined();
    expect(accountSettings.get(`${acct}::${LLM_MODEL_ID_SETTING_KEY}`)).toBeUndefined();
    expect(accountSettings.get(`${acct}::${LLM_API_KEY_SETTING_KEY}`)).toBe("sk-secret-orig");
  });

  it("blocks incapable models (no tool_call or <128K context) via Model Capability Gate before writing", async () => {
    const noTools = await writeAgentConfig(acct, {
      llm: {
        baseURL: "https://api.deepseek.com/v1",
        modelId: "deepseek-r1",
        apiKey: "sk-should-not-write",
      },
    });
    expect(noTools.ok).toBe(false);
    if (!noTools.ok) expect(noTools.field).toBe("llm.modelId");

    const smallCtx = await writeAgentConfig(acct, {
      llm: {
        baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        modelId: "qwen2.5-7b-instruct",
      },
    });
    expect(smallCtx.ok).toBe(false);
    if (!smallCtx.ok) expect(smallCtx.field).toBe("llm.modelId");

    // Nothing was persisted on blocked attempts
    expect(accountSettings.size).toBe(0);
  });

  it("wipes saved apiKey when baseURL origin changes without a new apiKey, and keeps apiKey on same-origin update", async () => {
    // 1. Save initial DeepSeek config with API key
    const first = await writeAgentConfig(acct, {
      llm: {
        baseURL: "https://api.deepseek.com/v1/chat/completions",
        modelId: "deepseek-flash",
        apiKey: "sk-deepseek-secret-1234",
      },
    });
    expect(first).toEqual({
      ok: true,
      updated: ["llm.baseURL", "llm.modelId", "llm.apiKey"],
    });
    expect(accountSettings.get(`${acct}::${LLM_BASE_URL_SETTING_KEY}`)).toBe(
      "https://api.deepseek.com/v1",
    );
    expect(accountSettings.get(`${acct}::${LLM_API_KEY_SETTING_KEY}`)).toBe(
      "sk-deepseek-secret-1234",
    );

    // 2. Same-origin update (changing model or path on same host) preserves saved apiKey
    const sameOrigin = await writeAgentConfig(acct, {
      llm: {
        baseURL: "https://api.deepseek.com/v1",
        modelId: "deepseek-v4-pro",
      },
    });
    expect(sameOrigin.ok).toBe(true);
    expect(accountSettings.get(`${acct}::${LLM_API_KEY_SETTING_KEY}`)).toBe(
      "sk-deepseek-secret-1234",
    );

    // 3. Switching to a DIFFERENT origin without apiKey wipes the old apiKey so it never leaks!
    const movedOrigin = await writeAgentConfig(acct, {
      llm: {
        baseURL: "https://api.openai.com/v1",
        modelId: "gpt-6.2-sol",
      },
    });
    expect(movedOrigin.ok).toBe(true);
    expect(accountSettings.get(`${acct}::${LLM_BASE_URL_SETTING_KEY}`)).toBe(
      "https://api.openai.com/v1",
    );
    expect(accountSettings.get(`${acct}::${LLM_API_KEY_SETTING_KEY}`)).toBe("");

    // 4. Built-in free preset is allowed cleanly
    const freeRes = await writeAgentConfig(acct, {
      llm: {
        baseURL: FREE_LLM_PRESET.baseURL,
        modelId: FREE_LLM_PRESET.modelId,
      },
    });
    expect(freeRes.ok).toBe(true);

    // 5. Leftover BYO key on free Kilo origin MUST be wiped when switching modelId to a non-free model (even on modelId-only partial update!)
    accountSettings.set(`${acct}::${LLM_BASE_URL_SETTING_KEY}`, FREE_LLM_PRESET.baseURL);
    accountSettings.set(`${acct}::${LLM_MODEL_ID_SETTING_KEY}`, FREE_LLM_PRESET.modelId);
    accountSettings.set(`${acct}::${LLM_API_KEY_SETTING_KEY}`, "sk-byo-leftover-do-not-leak");
    const kiloPartialModel = await writeAgentConfig(acct, {
      llm: { modelId: "claude-sonnet-5-5" },
    });
    expect(kiloPartialModel.ok).toBe(true);
    expect(accountSettings.get(`${acct}::${LLM_API_KEY_SETTING_KEY}`)).toBe("");

    // 6. Clearing a BYO baseURL to "" without apiKey also wipes the BYO key so it cannot attach to env baseURL
    accountSettings.set(`${acct}::${LLM_BASE_URL_SETTING_KEY}`, "https://api.deepseek.com/v1");
    accountSettings.set(`${acct}::${LLM_API_KEY_SETTING_KEY}`, "sk-deepseek-clear-on-reset");
    const clearedUrl = await writeAgentConfig(acct, {
      llm: { baseURL: "" },
    });
    expect(clearedUrl.ok).toBe(true);
    expect(accountSettings.get(`${acct}::${LLM_API_KEY_SETTING_KEY}`)).toBe("");

    // 7. Clearing FREE_LLM_PRESET.baseURL to "" (after restoreFreeLlmAction kept a BYO key) ALSO wipes the leftover key!
    accountSettings.set(`${acct}::${LLM_BASE_URL_SETTING_KEY}`, FREE_LLM_PRESET.baseURL);
    accountSettings.set(`${acct}::${LLM_MODEL_ID_SETTING_KEY}`, FREE_LLM_PRESET.modelId);
    accountSettings.set(`${acct}::${LLM_API_KEY_SETTING_KEY}`, "sk-deepseek-after-free-clear");
    const clearedFromFree = await writeAgentConfig(acct, {
      llm: { baseURL: "" },
    });
    expect(clearedFromFree.ok).toBe(true);
    expect(accountSettings.get(`${acct}::${LLM_API_KEY_SETTING_KEY}`)).toBe("");
  });

  it("clears old apiKey BEFORE writing new baseURL on sequential fallback when setAccountSettingsBatch is absent", async () => {
    disableBatchWrites = true;
    accountSettings.set(`${acct}::${LLM_BASE_URL_SETTING_KEY}`, "https://api.deepseek.com/v1");
    accountSettings.set(`${acct}::${LLM_MODEL_ID_SETTING_KEY}`, "deepseek-flash");
    accountSettings.set(`${acct}::${LLM_API_KEY_SETTING_KEY}`, "sk-old-deepseek-secret");

    // Simulate a mid-write failure when writing the new baseURL
    failOnSettingKey = LLM_BASE_URL_SETTING_KEY;
    await expect(
      writeAgentConfig(acct, {
        llm: {
          baseURL: "https://api.openai.com/v1",
          modelId: "gpt-6.2-sol",
        },
      }),
    ).rejects.toThrow("simulated failure writing llm_base_url");

    // API key clear ran FIRST, so the old key is already wiped and can never pair with the new origin
    expect(writeOrder[0]).toEqual({ key: LLM_API_KEY_SETTING_KEY, value: "" });
    expect(writeOrder[1]).toEqual({ key: LLM_BASE_URL_SETTING_KEY, value: "https://api.openai.com/v1" });
    expect(accountSettings.get(`${acct}::${LLM_API_KEY_SETTING_KEY}`)).toBe("");
  });

  it("allows local LLM endpoints in the trusted single-user context", async () => {
    const result = await writeAgentConfig("acct_default", { llm: { baseURL: "http://127.0.0.1:11434/v1", modelId: "qwen3.8-flash" } });
    expect(result.ok).toBe(true);
  });

  it("validates push_webhook, push_wecom, and URL-form push_bark against SSRF before writing any push key", async () => {
    try {
      accounts.set("acct_member", { id: "acct_member", isOwner: false });
      accounts.set("acct_owner", { id: "acct_owner", isOwner: true });

      // Cloud metadata blocked for everyone (even owner), with zero partial writes when paired with valid bark key
      for (const badPush of [
        { webhook: "http://169.254.169.254/hook", bark: "valid_device_key" },
        { wecom: "https://rebind-imds.evil.test/hook", bark: "valid_device_key" },
        { bark: "http://169.254.169.254/mykey" },
      ]) {
        const res = await writeAgentConfig("acct_owner", { push: badPush });
        expect(res.ok).toBe(false);
      }
      expect(accountSettings.size).toBe(0);

      // LAN and HTTP URLs are permitted for the trusted single-user operator.
      // Valid HTTPS push URL + Bark device key succeeds
      const okMember = await writeAgentConfig("acct_default", {
        push: {
          bark: "my_bark_key",
          webhook: "https://hooks.example.com/notify",
          wecom: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc",
        },
      });
      expect(okMember.ok).toBe(true);
      expect(accountSettings.get("acct_default::push_bark")).toBe("my_bark_key");
      expect(accountSettings.get("acct_default::push_webhook")).toBe("https://hooks.example.com/notify");
    } finally {
    }
  });
});
