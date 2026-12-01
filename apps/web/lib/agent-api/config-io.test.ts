import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_FALLBACK_CATALOG, FREE_LLM_PRESET } from "@media-track/workflow";
import { setLlmEndpointTestHooksForTests } from "../llm-endpoint-guard";

const accountSettings = new Map<string, string>();
const globalSettings = new Map<string, string>();
const accounts = new Map<string, { id: string; isOwner: boolean }>();
let disableBatchWrites = false;
let failOnSettingKey: string | null = null;
const writeOrder: Array<{ key: string; value: string }> = [];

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
  LLM_API_KEY_SETTING_KEY,
  LLM_BASE_URL_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
} from "../workflow-runtime";
import { maskSecret, isMaskedPlaceholder, writeAgentConfig } from "./config-io";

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

  it("blocks LAN/loopback/plain-HTTP LLM baseURLs for multi-user non-owners while allowing owner Ollama", async () => {
    const prevMultiUser = process.env.MEDIA_TRACK_MULTI_USER;
    try {
      process.env.MEDIA_TRACK_MULTI_USER = "1";
      accounts.set("acct_member", { id: "acct_member", isOwner: false });
      accounts.set("acct_owner", { id: "acct_owner", isOwner: true });

      for (const badUrl of [
        "http://127.0.0.1:11434/v1",
        "http://192.168.1.5:8080/v1",
        "https://192.168.1.5:8080/v1",
        "https://rebind-lan.evil.test/v1",
        "http://api.deepseek.com/v1",
      ]) {
        const res = await writeAgentConfig("acct_member", {
          llm: { baseURL: badUrl, modelId: "deepseek-flash" },
        });
        expect(res.ok, badUrl).toBe(false);
        if (!res.ok) expect(res.field).toBe("llm.baseURL");
      }
      expect(accountSettings.size).toBe(0);

      // Owner can still configure local Ollama
      const ownerOk = await writeAgentConfig("acct_owner", {
        llm: { baseURL: "http://127.0.0.1:11434/v1", modelId: "qwen3.8-flash" },
      });
      expect(ownerOk.ok).toBe(true);
    } finally {
      if (prevMultiUser !== undefined) process.env.MEDIA_TRACK_MULTI_USER = prevMultiUser;
      else delete process.env.MEDIA_TRACK_MULTI_USER;
    }
  });

  it("validates push_webhook, push_wecom, and URL-form push_bark against SSRF before writing any push key", async () => {
    const prevMultiUser = process.env.MEDIA_TRACK_MULTI_USER;
    try {
      process.env.MEDIA_TRACK_MULTI_USER = "1";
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

      // Non-owner blocked from LAN/loopback/plain-HTTP webhook, wecom, and URL-form bark
      for (const badMemberPush of [
        { webhook: "http://127.0.0.1:8080/hook" },
        { wecom: "https://192.168.1.5/hook" },
        { bark: "http://192.168.1.5:8080/mykey" },
        { webhook: "https://rebind-lan.evil.test/hook" },
        { webhook: "http://public.example.com/hook" },
      ]) {
        const res = await writeAgentConfig("acct_member", { push: badMemberPush });
        expect(res.ok).toBe(false);
      }
      expect(accountSettings.size).toBe(0);

      // Valid non-owner HTTPS push URL + Bark device key succeeds
      const okMember = await writeAgentConfig("acct_member", {
        push: {
          bark: "my_bark_key",
          webhook: "https://hooks.example.com/notify",
          wecom: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc",
        },
      });
      expect(okMember.ok).toBe(true);
      expect(accountSettings.get("acct_member::push_bark")).toBe("my_bark_key");
      expect(accountSettings.get("acct_member::push_webhook")).toBe("https://hooks.example.com/notify");
    } finally {
      if (prevMultiUser !== undefined) process.env.MEDIA_TRACK_MULTI_USER = prevMultiUser;
      else delete process.env.MEDIA_TRACK_MULTI_USER;
    }
  });
});
