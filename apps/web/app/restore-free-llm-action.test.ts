import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository, FREE_LLM_PRESET, clearModelCatalogCache, isFreeLlmPreset } from "@media-track/workflow";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

/** 「换回免费模型」一键写库：落点/账号域与 saveLlmConfigAction 一致，且必须让
 *  设置页判定回出厂态（生效值逐字 == 出厂预设），已存 API Key 保留不动。 */
describe("restoreFreeLlmAction", () => {
  let repo: InMemoryWorkflowRepository;
  let actions: typeof import("./actions");
  let runtime: typeof import("../lib/workflow-runtime");
  const accountId = "acct_default";

  beforeEach(async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    clearModelCatalogCache();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline test"));
    repo = new InMemoryWorkflowRepository();
    vi.resetModules();
    vi.doMock("../lib/workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("../lib/workflow-runtime")>("../lib/workflow-runtime");
      return {
        ...actual,
        getWorkflowRepository: () => repo,
        getCurrentAccountId: async () => accountId,
      };
    });
    actions = await import("./actions");
    runtime = await import("../lib/workflow-runtime");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearModelCatalogCache();
  });

  it("把出厂预设写进本账号 settings（baseURL 已 normalize），已存 API Key 原样保留", async () => {
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_model_id", "deepseek-chat");
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-keep-me");

    expect(await actions.restoreFreeLlmAction()).toEqual({ success: true });

    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBe(FREE_LLM_PRESET.baseURL);
    expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBe("kilo-auto/free");
    // blank-keep 语义：免费池无 key 直连用不到它；用户再换回自己的服务时 key 还在。
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("sk-keep-me");
  });

  it("写库后设置页判定回出厂态：生效值 == 出厂预设（source 是 db，但 predicate 必须为真）", async () => {
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com");
    await repo.setAccountSetting(accountId, "llm_model_id", "deepseek-chat");

    expect(await actions.restoreFreeLlmAction()).toEqual({ success: true });

    // 与设置页同一读法：account-scoped facade（自有行优先、全局行兜底）。
    const scoped = runtime.getAccountScopedSettings(accountId, repo);
    const resolved = await runtime.resolveAgentModelConfig(scoped, {} as unknown as NodeJS.ProcessEnv);
    expect(resolved.source).toBe("db");
    expect(resolved).toMatchObject({ baseURL: FREE_LLM_PRESET.baseURL, modelId: FREE_LLM_PRESET.modelId });
    // 设置页（Task 4）按 isFreeLlmPreset 判定免费档，不按 source —— 点完按钮
    // 界面必须回到出厂态（胶囊「Kilo 免费池」、预填、无按钮）。
    expect(isFreeLlmPreset(resolved)).toBe(true);
  });

  it("第二次写库（modelId）抛错 → 返回失败，且第一个 key 补偿回滚旧值，不留半切换状态", async () => {
    // 两次 setSetting 之间失败：baseURL 已被覆盖成 Kilo、modelId 仍旧值 ——
    // 无回滚就是持续生效的混合配置（用户不重试不自愈）。
    let failModelIdWrites = false;
    class ModelIdWriteBoom extends InMemoryWorkflowRepository {
      override async setAccountSetting(accountId: string, key: string, value: string): Promise<void> {
        if (failModelIdWrites && key === "llm_model_id") throw new Error("model-id write boom");
        return super.setAccountSetting(accountId, key, value);
      }
    }
    repo = new ModelIdWriteBoom();
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_model_id", "deepseek-chat");
    failModelIdWrites = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await actions.restoreFreeLlmAction()).toEqual({ success: false, message: "换回失败，请稍后重试" });

    // 补偿回滚生效：baseURL 回到旧值（不是停在 Kilo），modelId 未被改动。
    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBe("https://api.deepseek.com/v1");
    expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBe("deepseek-chat");
    // 原始错误照旧进服务端日志（回滚不得掩盖它）。
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("does not forward the previous provider's key during the two-write Kilo restore", async () => {
    const previousModel = "vendor/old-model";
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_model_id", previousModel);
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-old-provider");

    const scoped = runtime.getAccountScopedSettings(accountId, repo);
    const write = repo.setAccountSetting.bind(repo);
    let duringRestore: Awaited<ReturnType<typeof runtime.resolveAgentModelConfig>> | undefined;
    vi.spyOn(repo, "setAccountSetting").mockImplementation(async (id, key, value) => {
      await write(id, key, value);
      if (key === "llm_base_url") {
        duringRestore = await runtime.resolveAgentModelConfig(scoped, {} as NodeJS.ProcessEnv);
      }
    });

    expect(await actions.restoreFreeLlmAction()).toEqual({ success: true });
    expect(duringRestore).toEqual({ baseURL: FREE_LLM_PRESET.baseURL, modelId: previousModel, source: "db", shareWithMobile: false });
  });

  it("只写当前账号的行，别的账号配置不受影响", async () => {
    await repo.setAccountSetting("acct_other", "llm_base_url", "https://api.deepseek.com");
    await repo.setAccountSetting("acct_other", "llm_model_id", "deepseek-chat");

    expect(await actions.restoreFreeLlmAction()).toEqual({ success: true });

    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBe(FREE_LLM_PRESET.baseURL);
    expect(await repo.getAccountSetting("acct_other", "llm_base_url")).toBe("https://api.deepseek.com");
    expect(await repo.getAccountSetting("acct_other", "llm_model_id")).toBe("deepseek-chat");
  });

  it("未登录调用（requireAuthenticatedAccountId 抛错）时拒绝写库", async () => {
    vi.resetModules();
    vi.doMock("../lib/workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("../lib/workflow-runtime")>("../lib/workflow-runtime");
      return {
        ...actual,
        getWorkflowRepository: () => repo,
        requireAuthenticatedAccountId: async () => {
          throw new actual.UnauthenticatedAccountError();
        },
      };
    });
    const unauthActions = await import("./actions");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await unauthActions.restoreFreeLlmAction()).toEqual({
      success: false,
      message: "换回失败，请稍后重试",
    });
    expect(await repo.getAccountSetting("acct_unauthenticated", "llm_base_url")).toBeNull();
    consoleError.mockRestore();
  });
});

/** 设置页免费态 details 文案的承诺：「清空地址保存即恢复默认」。免费态表单
 *  预填出厂值，用户只清空 Base URL 保存时，modelId 仍带着预填的预设模型名
 *  一起提交 —— saveLlmConfigAction 必须落库成整行清空（baseURL 与 modelId
 *  双双空）。只清 baseURL 留下 modelId 会得到半截配置：resolveAgentModelConfig
 *  只对「baseURL 与 modelId 双空」回落免费预设，半截照原样返回、下游 llmConfigError
 *  fail-fast，文案就成了假话（task-4 报告疑虑 1，review 拍板修法）。 */
describe("saveLlmConfigAction 清空地址保存即恢复默认", () => {
  let repo: InMemoryWorkflowRepository;
  let actions: typeof import("./actions");
  let runtime: typeof import("../lib/workflow-runtime");
  let endpointGuard: typeof import("../lib/llm-endpoint-guard");
  const accountId = "acct_default";

  beforeEach(async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    clearModelCatalogCache();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline test"));
    repo = new InMemoryWorkflowRepository();
    vi.resetModules();
    vi.doMock("../lib/workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("../lib/workflow-runtime")>("../lib/workflow-runtime");
      return {
        ...actual,
        getWorkflowRepository: () => repo,
        getCurrentAccountId: async () => accountId,
      };
    });
    endpointGuard = await import("../lib/llm-endpoint-guard");
    endpointGuard.setLlmEndpointTestHooksForTests({
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    actions = await import("./actions");
    runtime = await import("../lib/workflow-runtime");
  });

  afterEach(() => {
    endpointGuard?.setLlmEndpointTestHooksForTests(null);
    vi.restoreAllMocks();
    clearModelCatalogCache();
  });

  // 与设置页同一读法：account-scoped facade + 显式空 env（不掺本进程环境变量）。
  const resolve = async () => {
    const scoped = runtime.getAccountScopedSettings(accountId, repo);
    return runtime.resolveAgentModelConfig(scoped, {} as unknown as NodeJS.ProcessEnv);
  };

  it("出厂态表单只清空 Base URL 保存（modelId 仍传预设模型名）→ 双双清空，回落免费预设", async () => {
    expect(
      await actions.saveLlmConfigAction({ baseURL: "", modelId: FREE_LLM_PRESET.modelId, apiKey: "" }),
    ).toEqual({ success: true });

    // DB 整行清空：{baseURL:"", modelId:预设名} 这种半截行就是本次修的 bug。
    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBeFalsy();
    expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBeFalsy();
    const resolved = await resolve();
    expect(isFreeLlmPreset(resolved)).toBe(true);
    expect(resolved).toMatchObject({ baseURL: FREE_LLM_PRESET.baseURL, modelId: FREE_LLM_PRESET.modelId });
  });

  it("自带态（deepseek）只清空 Base URL（含纯空白）→ 同样双双清空，回落免费预设", async () => {
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_model_id", "deepseek-chat");

    expect(
      await actions.saveLlmConfigAction({ baseURL: "   ", modelId: "deepseek-chat", apiKey: "" }),
    ).toEqual({ success: true });

    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBeFalsy();
    expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBeFalsy();
    expect(isFreeLlmPreset(await resolve())).toBe(true);
  });

  it("baseURL 非空时行为不变：baseURL 走 normalize、modelId 照用户输入（trim）存", async () => {
    expect(
      await actions.saveLlmConfigAction({
        baseURL: "https://api.deepseek.com/v1/",
        modelId: "  deepseek-chat  ",
        apiKey: "",
      }),
    ).toEqual({ success: true });

    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBe("https://api.deepseek.com/v1");
    expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBe("deepseek-chat");
  });

  it("跨厂商切换不同 host 且留空 Key 保存时，必须清空旧厂商 LLM_API_KEY 并拦截 SSRF 地址", async () => {
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_model_id", "deepseek-flash");
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-deepseek-private-key");

    // SSRF metadata endpoint rejected cleanly
    const ssrfRes = await actions.saveLlmConfigAction({
      baseURL: "http://169.254.169.254/latest/meta-data",
      modelId: "deepseek-flash",
      apiKey: "",
    });
    expect(ssrfRes.success).toBe(false);
    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBe("https://api.deepseek.com/v1");

    // Switching to another host with blank apiKey MUST clear the old DeepSeek key!
    const switchRes = await actions.saveLlmConfigAction({
      baseURL: "http://127.0.0.1:11434/v1",
      modelId: "qwen3.8-flash",
      apiKey: "",
    });
    expect(switchRes.success).toBe(true);
    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBe("http://127.0.0.1:11434/v1");
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("");

    // Also covers: DeepSeek key preserved after clearing baseURL back to free fallback -> switching to a new host with blank key MUST clear the leftover key!
    await repo.setAccountSetting(accountId, "llm_base_url", "");
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-leftover-from-earlier-byo");
    const afterEmptySwitch = await actions.saveLlmConfigAction({
      baseURL: "https://relay.example.com/v1",
      modelId: "deepseek-flash",
      apiKey: "",
    });
    expect(afterEmptySwitch.success).toBe(true);
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("");

    // Clearing BYO baseURL to "" also wipes the BYO key so it cannot attach to an env baseURL host
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-byo-clear-me");
    expect(
      await actions.saveLlmConfigAction({ baseURL: "", modelId: "deepseek-flash", apiKey: "" }),
    ).toEqual({ success: true });
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("");

    // Even after restoreFreeLlmAction() (previousBaseURL === FREE_LLM_PRESET.baseURL with leftover BYO key),
    // clearing baseURL to "" MUST wipe the leftover BYO key so it cannot leak to env AGENT_MODEL_BASE_URL!
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-byo-after-restore-clear");
    expect(await actions.restoreFreeLlmAction()).toEqual({ success: true });
    expect(
      await actions.saveLlmConfigAction({ baseURL: "", modelId: FREE_LLM_PRESET.modelId, apiKey: "" }),
    ).toEqual({ success: true });
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("");
  });

  it("requires a freshly submitted Kilo key before saving a paid model and keeps the existing config on rejection", async () => {
    await repo.setAccountSetting(accountId, "llm_base_url", FREE_LLM_PRESET.baseURL);
    await repo.setAccountSetting(accountId, "llm_model_id", "reflection/beam-free");
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-leftover-byo");
    const paidModel = { baseURL: `${FREE_LLM_PRESET.baseURL}/`, modelId: " amazon/ergo-1.0 " };

    for (const keyInput of [{ apiKey: "   " }, { apiKey: "sk-new-kilo", clearApiKey: true }]) {
      expect(await actions.saveLlmConfigAction({ ...paidModel, ...keyInput })).toEqual({
        success: false,
        message: expect.stringContaining("Kilo 免费池免 Key 仅支持免费模型"),
      });
      expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBe("reflection/beam-free");
      expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("sk-leftover-byo");
    }

    expect(await actions.saveLlmConfigAction({ ...paidModel, apiKey: "sk-new-kilo" })).toEqual({ success: true });
    expect(await resolve()).toMatchObject({ modelId: "amazon/ergo-1.0", apiKey: "sk-new-kilo" });
  });

  it("keeps a Custom Kilo key for a free ID until the keyless tab is saved", async () => {
    const kilo = { baseURL: FREE_LLM_PRESET.baseURL, modelId: "nvidia/nemotron-3.5-lightning:free" };
    const apiKey = "sk-kilo-test";
    expect(await actions.saveLlmConfigAction({ ...kilo, apiKey })).toEqual({ success: true });
    expect(await resolve()).toEqual({ ...kilo, apiKey, source: "db", shareWithMobile: false });

    const paid = { ...kilo, modelId: "vendor/paid" };
    expect(await actions.saveLlmConfigAction({ ...paid, apiKey: "" })).toEqual({ success: true });
    expect(await resolve()).toEqual({ ...paid, apiKey, source: "db", shareWithMobile: false });

    expect(await actions.saveLlmConfigAction({ ...kilo, apiKey, keylessKilo: true })).toEqual({ success: true });
    expect(await resolve()).toEqual({ ...kilo, source: "db", shareWithMobile: false });
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("");
  });

  it("saves the selected keyless Kilo model without carrying over the previous provider's key", async () => {
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_model_id", "deepseek-flash");
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-byo-never-leak-to-kilo");
    const modelId = "nvidia/nemotron-3-ultra-550b-a55b:free";
    expect(await actions.saveLlmConfigAction({ baseURL: FREE_LLM_PRESET.baseURL, modelId, apiKey: "" }))
      .toEqual({ success: true });
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("");
    expect(await resolve()).toEqual({ baseURL: FREE_LLM_PRESET.baseURL, modelId, source: "db", shareWithMobile: false });
  });

  it("评估前置拦截：拒绝将不支持工具调用或上下文 <128K 的 block 模型写库，同时放行警告模型与免费兜底预设", async () => {
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_model_id", "deepseek-flash");
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-existing-good-key");

    // Block small-context model (gpt-3.5-turbo: 16K < 128K) BEFORE touching DB
    const blockedSmallCtx = await actions.saveLlmConfigAction({
      baseURL: "https://api.openai.com/v1",
      modelId: "gpt-3.5-turbo",
      apiKey: "sk-openai-bad",
    });
    expect(blockedSmallCtx.success).toBe(false);
    expect(blockedSmallCtx.message).toContain("未通过能力门禁");
    // Existing DB config must remain completely untouched
    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBe("https://api.deepseek.com/v1");
    expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBe("deepseek-flash");
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("sk-existing-good-key");

    // Block no-tools model (deepseek-r1: toolCall=false) BEFORE touching DB
    const blockedNoTools = await actions.saveLlmConfigAction({
      baseURL: "https://api.deepseek.com/v1",
      modelId: "deepseek-r1",
      apiKey: "sk-r1",
    });
    expect(blockedNoTools.success).toBe(false);
    expect(blockedNoTools.message).toContain("不支持工具调用");
    expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBe("deepseek-flash");

    // Outdated warning model (gpt-4o) is still saveable with explicit warning message
    const warnOutdated = await actions.saveLlmConfigAction({
      baseURL: "https://api.openai.com/v1",
      modelId: "gpt-4o",
      apiKey: "sk-openai-legacy",
    });
    expect(warnOutdated.success).toBe(true);
    expect(warnOutdated.message).toContain("能力提示");
    expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBe("gpt-4o");

    // Built-in FREE_LLM_PRESET is always allowed cleanly
    const freeRes = await actions.saveLlmConfigAction({
      baseURL: FREE_LLM_PRESET.baseURL,
      modelId: FREE_LLM_PRESET.modelId,
      apiKey: "",
    });
    expect(freeRes).toEqual({ success: true });
    expect(await repo.getAccountSetting(accountId, "llm_model_id")).toBe(FREE_LLM_PRESET.modelId);
  });

  it("非原子顺序回落路径：切换域名并写入新 Key 时，先清旧 Key 再写新 baseURL 与新 Key", async () => {
    await repo.setAccountSetting(accountId, "llm_base_url", "https://api.deepseek.com/v1");
    await repo.setAccountSetting(accountId, "llm_model_id", "deepseek-flash");
    await repo.setAccountSetting(accountId, "llm_api_key", "sk-old-deepseek");

    const repoWithOptionalBatch = repo as {
      setAccountSettingsBatch?: typeof repo.setAccountSettingsBatch | undefined;
    };
    const origBatch = repoWithOptionalBatch.setAccountSettingsBatch;
    repoWithOptionalBatch.setAccountSettingsBatch = undefined;
    const writes: Array<[string, string]> = [];
    const origSet = repo.setAccountSetting.bind(repo);
    repo.setAccountSetting = async (acct: string, key: string, value: string) => {
      writes.push([key, value]);
      return origSet(acct, key, value);
    };
    try {
      const res = await actions.saveLlmConfigAction({
        baseURL: "https://api.openai.com/v1",
        modelId: "gpt-4o",
        apiKey: "sk-new-openai",
      });
      expect(res.success).toBe(true);
      expect(writes).toEqual([
        ["llm_api_key", ""],
        ["llm_base_url", "https://api.openai.com/v1"],
        ["llm_model_id", "gpt-4o"],
        ["llm_api_key", "sk-new-openai"],
        ["llm_kilo_key_binding", ""],
      ]);
    } finally {
      repo.setAccountSetting = origSet;
      repoWithOptionalBatch.setAccountSettingsBatch = origBatch;
    }
  });
});
