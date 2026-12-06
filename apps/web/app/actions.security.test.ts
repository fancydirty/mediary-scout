import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

const probeJevMock = vi.fn();
const sendPushMock = vi.fn();

const prevDemo = process.env.MEDIA_TRACK_DEMO_MODE;

describe("Server Actions security regression suite (Prowlarr / Jev / Push / Untrack)", () => {
  let repo: InMemoryWorkflowRepository;
  let actions: typeof import("./actions");
  let rt: typeof import("../lib/workflow-runtime");
  let guard: typeof import("../lib/llm-endpoint-guard");
  let authenticated = true;
  let currentAccountId = "acct_owner";
  let currentIsOwner = true;
  let untrackTrackedTitleSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    authenticated = true;
    currentAccountId = "acct_owner";
    currentIsOwner = true;
    probeJevMock.mockReset();
    sendPushMock.mockReset();
    untrackTrackedTitleSpy = vi.fn(async () => ({ status: "untracked" as const, removedSeasons: 1 }));
    repo = new InMemoryWorkflowRepository();
    vi.resetModules();

    vi.doMock("../lib/workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("../lib/workflow-runtime")>(
        "../lib/workflow-runtime",
      );
      return {
        ...actual,
        getWorkflowRepository: () => repo,
        getCurrentAccountId: async () =>
          authenticated ? currentAccountId : actual.UNAUTHENTICATED_ACCOUNT_ID,
        requireAuthenticatedAccountId: async () => {
          if (!authenticated) throw new actual.UnauthenticatedAccountError();
          return currentAccountId;
        },
        untrackTrackedTitle: untrackTrackedTitleSpy,
      };
    });

    vi.doMock("../lib/settings-attention-server", async () => {
      const actual = await vi.importActual<typeof import("../lib/settings-attention-server")>(
        "../lib/settings-attention-server",
      );
      return {
        ...actual,
        resolveCurrentIsOwner: async () => (authenticated ? currentIsOwner : false),
      };
    });

    vi.doMock("../lib/jev-probe", async () => {
      const actual = await vi.importActual<typeof import("../lib/jev-probe")>("../lib/jev-probe");
      return { ...actual, probeJev: probeJevMock };
    });

    vi.doMock("@media-track/workflow", async () => {
      const actual = await vi.importActual<typeof import("@media-track/workflow")>(
        "@media-track/workflow",
      );
      return {
        ...actual,
        sendPushNotifications: sendPushMock,
        fetchDistilledModelCatalog: vi.fn(async () => actual.BUILTIN_FALLBACK_CATALOG),
      };
    });

    rt = await import("../lib/workflow-runtime");
    guard = await import("../lib/llm-endpoint-guard");
    guard.setLlmEndpointTestHooksForTests({
      lookupImpl: async (hostname: string) => {
        if (hostname === "rebind-imds.evil.test") {
          return [{ address: "169.254.169.254", family: 4 }];
        }
        if (hostname === "rebind-lan.evil.test") {
          return [{ address: "192.168.1.99", family: 4 }];
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
    });
    actions = await import("./actions");
  });

  afterEach(() => {
    guard.setLlmEndpointTestHooksForTests(null);
    vi.doUnmock("../lib/workflow-runtime");
    vi.doUnmock("../lib/settings-attention-server");
    vi.doUnmock("../lib/jev-probe");
    vi.doUnmock("@media-track/workflow");
    vi.resetModules();
    if (prevDemo !== undefined) process.env.MEDIA_TRACK_DEMO_MODE = prevDemo;
    else delete process.env.MEDIA_TRACK_DEMO_MODE;
  });

  describe("Prowlarr owner guard, SSRF protection, and cross-origin key wipe", () => {
    it("blocks non-owner accounts from saving or clearing Prowlarr config in multi-user mode", async () => {
      currentAccountId = "acct_member";
      currentIsOwner = false;

      const saveRes = await actions.saveProwlarrConfigAction({
        baseURL: "http://192.168.1.10:9696",
        apiKey: "prowlarr-key",
      });
      expect(saveRes.success).toBe(false);
      expect(saveRes.message).toContain("请先登录");
      expect(await repo.getAccountSetting("acct_member", rt.PROWLARR_BASE_URL_SETTING_KEY)).toBeNull();

      const clearRes = await actions.clearProwlarrConfigAction();
      expect(clearRes.success).toBe(false);
      expect(clearRes.message).toContain("请先登录");
    });

    it("rejects cloud metadata / DNS-rebinding URLs while allowing owner LAN Prowlarr", async () => {
      for (const badUrl of [
        "http://169.254.169.254/latest/meta-data",
        "http://100.100.100.200/latest/meta-data",
        "http://metadata.google.internal/computeMetadata/v1",
        "http://[fe80::1]:9696",
        "http://[fd00:ec2::254]:9696",
        "http://169.254.169.254.nip.io:9696",
        "https://rebind-imds.evil.test:9696",
        "ftp://192.168.1.10:9696",
      ]) {
        const res = await actions.saveProwlarrConfigAction({ baseURL: badUrl, apiKey: "k" });
        expect(res.success, badUrl).toBe(false);
      }

      const lanRes = await actions.saveProwlarrConfigAction({
        baseURL: "http://192.168.1.50:9696",
        apiKey: "sk-lan-prowlarr",
      });
      expect(lanRes.success).toBe(true);
      expect(await repo.getAccountSetting("acct_owner", rt.PROWLARR_BASE_URL_SETTING_KEY)).toBe(
        "http://192.168.1.50:9696",
      );
      expect(await repo.getAccountSetting("acct_owner", rt.PROWLARR_API_KEY_SETTING_KEY)).toBe(
        JSON.stringify({ v: 1, origin: "http://192.168.1.50:9696", apiKey: "sk-lan-prowlarr" }),
      );
    });

    it("atomically switches origins and refuses a new key observed with a stale URL", async () => {
      await repo.setAccountSetting("acct_owner", rt.PROWLARR_BASE_URL_SETTING_KEY, "http://192.168.1.50:9696");
      await repo.setAccountSetting("acct_owner", rt.PROWLARR_API_KEY_SETTING_KEY, "sk-old-prowlarr");

      const batch = vi.spyOn(repo, "setAccountSettingsBatch");
      const { PROWLARR_API_KEY_SETTING_KEY: keySetting, PROWLARR_BASE_URL_SETTING_KEY: urlSetting } = rt;
      const scoped = rt.getAccountScopedSettings("acct_owner", repo);
      const env = { NODE_ENV: "test" } as const;
      await expect(rt.getProwlarrConfig(scoped, env)).resolves.toEqual({ baseURL: "http://192.168.1.50:9696", apiKey: "sk-old-prowlarr" });
      const baseURL = "https://prowlarr-new.example.com";
      const apiKey = "new-key";
      await expect(actions.saveProwlarrConfigAction({ baseURL, apiKey })).resolves.toMatchObject({ success: true });
      expect(batch).toHaveBeenCalledExactlyOnceWith("acct_owner", [
        { key: urlSetting, value: baseURL },
        { key: keySetting, value: JSON.stringify({ v: 1, origin: baseURL, apiKey }) },
      ]);
      await expect(rt.getProwlarrConfig(scoped, env)).resolves.toEqual({ baseURL, apiKey });
      const staleUrl = "http://192.168.1.50:9696";
      await expect(rt.getProwlarrConfig({
        ...scoped, getOwnSetting: (key) => key === urlSetting ? Promise.resolve(staleUrl) : scoped.getOwnSetting(key),
      }, env)).resolves.toEqual({ baseURL: staleUrl, apiKey: undefined });
      await expect(actions.saveProwlarrConfigAction({ baseURL: "https://another.example.com", apiKey: "" })).resolves.toMatchObject({ success: true });
      expect(batch).toHaveBeenLastCalledWith("acct_owner", [
        { key: urlSetting, value: "https://another.example.com" }, { key: keySetting, value: "" },
      ]);
      await expect(actions.clearProwlarrConfigAction()).resolves.toMatchObject({ success: true });
      expect(batch).toHaveBeenLastCalledWith("acct_owner", [
        { key: urlSetting, value: "" }, { key: keySetting, value: "" },
      ]);
    });
  });

  describe("Jev multi-user non-owner custom baseUrl guard", () => {
    it("blocks non-owners from specifying a custom Jev baseUrl (prevents localhost/LAN/arbitrary SSRF)", async () => {
      currentAccountId = "acct_member";
      currentIsOwner = false;

      const customRes = await actions.saveJevConfigAction({
        apiKey: "sk-member-key",
        baseUrl: "http://127.0.0.1:8080/v1/systemone",
      });
      expect(customRes.success).toBe(false);
      expect(customRes.message).toContain("请先登录");
      expect(probeJevMock).not.toHaveBeenCalled();

      // Non-owners can still save their own API key against the default official Jev endpoint
      probeJevMock.mockResolvedValue({ ok: true, model: "typesafe/jev-1.13" });
      const defaultRes = await actions.saveJevConfigAction({
        apiKey: "sk-member-key",
        baseUrl: "",
      });
      expect(defaultRes.success).toBe(true);
      expect(probeJevMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("Push notification SSRF protection", () => {
    it("blocks metadata/DNS-rebinding URLs for all users, and blocks private/loopback/HTTP URLs for non-owners", async () => {
      // Even owner cannot save or test cloud metadata URLs
      for (const badUrl of [
        "http://169.254.169.254/latest/meta-data",
        "http://100.100.100.200/latest/meta-data",
        "http://metadata.google.internal/computeMetadata/v1",
        "https://rebind-imds.evil.test/hook",
      ]) {
        const saveRes = await actions.savePushSettingsAction({ webhook: badUrl });
        expect(saveRes.success, badUrl).toBe(false);
        const testRes = await actions.testPushNotificationAction({ webhook: badUrl });
        expect(testRes.success, badUrl).toBe(false);
      }
      expect(sendPushMock).not.toHaveBeenCalled();

      // Owner CAN save LAN webhook
      const ownerLanRes = await actions.savePushSettingsAction({
        webhook: "http://192.168.1.5:8080/hook",
      });
      expect(ownerLanRes.success).toBe(true);

      // Non-owner CANNOT save or test localhost / RFC1918 / DNS-rebound-LAN / plain HTTP webhooks
      currentAccountId = "acct_member";
      currentIsOwner = false;
      for (const nonOwnerBlocked of [
        "http://127.0.0.1:8080/hook",
        "https://localhost/hook",
        "https://192.168.1.5/hook",
        "https://rebind-lan.evil.test/hook",
        "http://public.example.com/hook",
      ]) {
        const saveRes = await actions.savePushSettingsAction({ wecom: nonOwnerBlocked });
        expect(saveRes.success, nonOwnerBlocked).toBe(false);
        const testRes = await actions.testPushNotificationAction({ webhook: nonOwnerBlocked });
        expect(testRes.success, nonOwnerBlocked).toBe(false);
      }
      expect(sendPushMock).not.toHaveBeenCalled();
    });
  });

  describe("untrackTitleAction authentication guard", () => {
    it("rejects unauthenticated callers BEFORE calling untrackTrackedTitle", async () => {
      authenticated = false;
      await expect(
        actions.untrackTitleAction({ tmdbId: 123, storageId: undefined, mediaKind: "movie" }),
      ).rejects.toBeInstanceOf(rt.UnauthenticatedAccountError);
      expect(untrackTrackedTitleSpy).not.toHaveBeenCalled();
    });
  });

  describe("saveLlmConfigAction single-user SSRF policy", () => {
    it("allows trusted local endpoints while always blocking cloud metadata", async () => {
      // Owner cannot save cloud metadata URLs
      const ownerImds = await actions.saveLlmConfigAction({
        baseURL: "https://169.254.169.254/v1",
        modelId: "deepseek-flash",
        apiKey: "",
      });
      expect(ownerImds.success).toBe(false);

      // Owner CAN save local Ollama
      const ownerOllama = await actions.saveLlmConfigAction({
        baseURL: "http://127.0.0.1:11434/v1",
        modelId: "qwen3.8-flash",
        apiKey: "",
      });
      expect(ownerOllama.success).toBe(true);
      expect(await repo.getAccountSetting("acct_owner", rt.LLM_BASE_URL_SETTING_KEY)).toBe(
        "http://127.0.0.1:11434/v1",
      );

      currentAccountId = "acct_default";
      currentIsOwner = true;
      const trustedLan = await actions.saveLlmConfigAction({ baseURL: "http://192.168.1.5:8080/v1", modelId: "local-model", apiKey: "" });
      expect(trustedLan.success).toBe(true);
      for (const badUrl of ["https://169.254.169.254/v1"]) {
        const res = await actions.saveLlmConfigAction({
          baseURL: badUrl,
          modelId: "deepseek-flash",
          apiKey: "sk-member",
        });
        expect(res.success, badUrl).toBe(false);
      }
      expect(await repo.getAccountSetting("acct_default", rt.LLM_BASE_URL_SETTING_KEY)).toBe("http://192.168.1.5:8080/v1");
    });
  });

  describe("saveQualityPreferenceAction clears stale selection_preference", () => {
    it("clears selection_preference so switching quality mode in Spaces takes effect immediately", async () => {
      await repo.setAccountSetting("acct_owner", rt.SELECTION_PREFERENCE_SETTING_KEY, "只收 1080p 轻量版");

      const highRes = await actions.saveQualityPreferenceAction("high");
      expect(highRes.success).toBe(true);
      expect(await repo.getAccountSetting("acct_owner", rt.QUALITY_PREFERENCE_SETTING_KEY)).toBe("high");
      expect(await repo.getAccountSetting("acct_owner", rt.SELECTION_PREFERENCE_SETTING_KEY)).toBe("");

      await repo.setAccountSetting("acct_owner", rt.SELECTION_PREFERENCE_SETTING_KEY, "仅收杜比视界");
      const anyRes = await actions.saveQualityPreferenceAction("any");
      expect(anyRes.success).toBe(true);
      expect(await repo.getAccountSetting("acct_owner", rt.QUALITY_PREFERENCE_SETTING_KEY)).toBe("");
      expect(await repo.getAccountSetting("acct_owner", rt.SELECTION_PREFERENCE_SETTING_KEY)).toBe("");
    });
  });
});
