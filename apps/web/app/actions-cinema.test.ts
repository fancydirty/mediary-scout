import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as actions from "./actions";

const fixtures = vi.hoisted(() => ({
  accountId: "acct_cinema_fixture",
  canManageCinema: vi.fn(async () => false),
  canRefreshCinemaDrive: vi.fn(async (_accountId: string, driveId: string) => driveId === "local"),
  addOrUpdateConnector: vi.fn(async () => ({ ok: true })),
  setConnectorEnabled: vi.fn(async () => ({ ok: true })),
  reprobeConnector: vi.fn(async () => ({ ok: true })),
  removeConnector: vi.fn(async () => ({ ok: true })),
  testConnection: vi.fn(async () => ({ ok: true, status: "active", message: "连接正常。" })),
  connectUcCookie: vi.fn(async () => ({ providerUid: "local-fixture" })),
  executeCueAction: vi.fn(async () => ({ ok: true, status: "queued", message: "queued" })),
  probeJev: vi.fn(async () => ({ ok: true, model: "fixture" })),
  validatePushChannelInput: vi.fn(async () => ({ ok: true })),
  sendPushNotifications: vi.fn(async () => []),
  refreshConfiguredMediaServers: vi.fn(async () => ({ refreshed: [], failures: [] })),
}));

let repo: InMemoryWorkflowRepository;

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: async () => true }));
vi.mock("../lib/sync/access", () => ({
  CINEMA_MANAGED_MESSAGE: "由影院主机管理",
  canManageCinema: fixtures.canManageCinema,
  canRefreshCinemaDrive: fixtures.canRefreshCinemaDrive,
}));
vi.mock("../lib/workflow-runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/workflow-runtime")>(),
  getWorkflowRepository: () => repo,
  getCurrentAccountId: async () => fixtures.accountId,
  requireAuthenticatedAccountId: async () => fixtures.accountId,
  isAccountOwner: async () => true,
  getAccountScopedSettings: () => repo,
  getActiveWorkspaceScope: async () => ({}),
  testConnection: fixtures.testConnection,
  connectUcCookie: fixtures.connectUcCookie,
}));
vi.mock("../lib/connector-registry", () => ({
  addOrUpdateConnector: fixtures.addOrUpdateConnector,
  setConnectorEnabled: fixtures.setConnectorEnabled,
  reprobeConnector: fixtures.reprobeConnector,
  removeConnector: fixtures.removeConnector,
}));
vi.mock("../lib/cue/execute-action", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/cue/execute-action")>(),
  executeCueAction: fixtures.executeCueAction,
}));
vi.mock("../lib/jev-probe", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/jev-probe")>(),
  probeJev: fixtures.probeJev,
}));
vi.mock("../lib/llm-endpoint-guard", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/llm-endpoint-guard")>(),
  validatePushChannelInput: fixtures.validatePushChannelInput,
}));
vi.mock("@media-track/workflow", async (importOriginal) => ({
  ...await importOriginal<typeof import("@media-track/workflow")>(),
  sendPushNotifications: fixtures.sendPushNotifications,
  refreshConfiguredMediaServers: fixtures.refreshConfiguredMediaServers,
}));

beforeEach(() => {
  vi.clearAllMocks();
  fixtures.canManageCinema.mockResolvedValue(false);
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("JEV_API_KEY", "");
  vi.stubEnv("JEV_BASE_URL", "");
  repo = new InMemoryWorkflowRepository();
  vi.spyOn(repo, "setSetting");
  vi.spyOn(repo, "setAccountSetting");
  vi.spyOn(repo, "setAccountSettingsBatch");
  vi.spyOn(repo, "tryUnbindConnectedStorage");
  vi.spyOn(repo, "deleteAgentMemory");
});

afterEach(() => vi.unstubAllEnvs());

describe("cinema-managed actions", () => {
  const denies = [
    ["add connector", () => actions.addConnectorAction({ baseUrl: "https://connector.example" })],
    ["inspect source definition", () => actions.previewSourceAction({ kind: "url", value: "https://example.invalid/definitions.json" })],
    ["install source definition", () => actions.installSourceAction({ definition: "{}", baseUrl: "https://example.invalid", test: { keyword: "example" } })],
    ["verify media response", () => actions.verifyConnectorAction("connector", 1, { keyword: "example" })],
    ["test saved magnetic search", () => actions.verifyProwlarrAction("example")],
    ["toggle connector", () => actions.toggleConnectorAction({ connectorId: "connector", enabled: false })],
    ["probe connector", () => actions.reprobeConnectorAction("connector")],
    ["remove connector", () => actions.removeConnectorAction("connector")],
    ["save push", () => actions.savePushSettingsAction({ bark: "fixture" })],
    ["clear push", () => actions.clearPushChannelAction("bark")],
    ["send push test", () => actions.testPushNotificationAction({ bark: "fixture" })],
    ["save patrol times", () => actions.saveDailySweepTimesAction(["07:00"])],
    ["save patrol concurrency", () => actions.savePatrolConcurrencyAction(2)],
    ["save LLM", () => actions.saveLlmConfigAction({ baseURL: "", modelId: "", apiKey: "" })],
    ["restore free LLM", () => actions.restoreFreeLlmAction()],
    ["save TMDB", () => actions.saveTmdbApiKeyAction("fixture")],
    ["clear TMDB", () => actions.clearTmdbApiKeyAction()],
    ["save Assrt", () => actions.saveAssrtTokenAction("fixture")],
    ["clear Assrt", () => actions.clearAssrtTokenAction()],
    ["save SubDL", () => actions.saveSubdlApiKeyAction("fixture")],
    ["clear SubDL", () => actions.clearSubdlApiKeyAction()],
    ["save Prowlarr", () => actions.saveProwlarrConfigAction({ baseURL: "", apiKey: "" })],
    ["clear Prowlarr", () => actions.clearProwlarrConfigAction()],
    ["save and probe Jev", () => actions.saveJevConfigAction({ baseUrl: "https://api.typesafe.ai/v1/systemone", apiKey: "fixture" })],
    ["clear Jev", () => actions.clearJevConfigAction()],
    ["toggle Jev", () => actions.setJevPrefilterEnabledAction(true)],
    ["toggle acquisition memory", () => actions.setAgentMemoryEnabledAction(true)],
    ["delete acquisition memory", () => actions.deleteAgentMemoryAction({ scope: "global" }, "fixture")],
    ["save external media server", () => actions.saveMediaServerSettingsAction({ delaySeconds: 5 })],
    ["clear external media server", () => actions.clearMediaServerChannelAction("emby")],
    ["send external media test", () => actions.testMediaServerRefreshAction()],
    ["unbind storage", () => actions.unbindStorageAction("shared")],
    ["execute local space-fill", () => actions.queueSpaceFillAction({ action: "acquire_movie", mediaType: "movie", title: "Fixture", tmdbId: 1 })],
  ] as const;

  it.each(denies)("denies %s before any writes or outbound probes", async (_name, act) => {
    const result = await act();
    expect(result).toMatchObject({ message: "由影院主机管理" });
    expect("success" in result ? result.success : result.ok).toBe(false);
    expect(fixtures.canManageCinema).toHaveBeenCalledWith(fixtures.accountId, expect.anything());
    expect(repo.setAccountSetting).not.toHaveBeenCalled();
    expect(repo.setAccountSettingsBatch).not.toHaveBeenCalled();
    expect(repo.setSetting).not.toHaveBeenCalled();
    expect(repo.tryUnbindConnectedStorage).not.toHaveBeenCalled();
    expect(repo.deleteAgentMemory).not.toHaveBeenCalled();
    expect(fixtures.addOrUpdateConnector).not.toHaveBeenCalled();
    expect(fixtures.setConnectorEnabled).not.toHaveBeenCalled();
    expect(fixtures.reprobeConnector).not.toHaveBeenCalled();
    expect(fixtures.removeConnector).not.toHaveBeenCalled();
    expect(fixtures.probeJev).not.toHaveBeenCalled();
    expect(fixtures.validatePushChannelInput).not.toHaveBeenCalled();
    expect(fixtures.sendPushNotifications).not.toHaveBeenCalled();
    expect(fixtures.refreshConfiguredMediaServers).not.toHaveBeenCalled();
    expect(fixtures.executeCueAction).not.toHaveBeenCalled();
  });

  it("lets a viewer probe a local drive and delegates local binding to the runtime", async () => {
    await expect(actions.testStorageConnectionAction("shared")).resolves.toEqual({
      ok: false, status: "frozen", message: "由影院主机管理",
    });
    expect(fixtures.testConnection).not.toHaveBeenCalled();
    await expect(actions.testStorageConnectionAction("local")).resolves.toMatchObject({ ok: true });
    expect(fixtures.testConnection).toHaveBeenCalledExactlyOnceWith(fixtures.accountId, "local");
    await expect(actions.connectUcAction("fixture", "local")).resolves.toMatchObject({ ok: true });
    expect(fixtures.connectUcCookie).toHaveBeenCalledExactlyOnceWith("fixture", "local");
  });

  it("keeps the shared Cue quality preference read-only on viewing devices", async () => {
    const write = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
    await expect(actions.saveQualityPreferenceAction("medium")).resolves.toMatchObject({
      success: false, message: expect.stringContaining("read_only"),
    });
    expect(fixtures.canManageCinema).toHaveBeenCalledWith(fixtures.accountId, repo);
    expect(write).not.toHaveBeenCalled();
    expect(repo.setAccountSetting).not.toHaveBeenCalled();
    expect(await repo.getAccountSetting(fixtures.accountId, "quality_preference")).toBeNull();
  });

  it("lets the host change the shared Cue quality preference", async () => {
    fixtures.canManageCinema.mockResolvedValue(true);
    await expect(actions.saveQualityPreferenceAction("medium")).resolves.toMatchObject({ success: true });
    expect(await repo.getAccountSetting(fixtures.accountId, "quality_preference")).toBe("medium");
  });

  it("keeps local hint dismissal available to viewers", async () => {
    await expect(actions.dismissLegacyDiscoveryUpgradeHintAction()).resolves.toEqual({ ok: true });
    expect(fixtures.canManageCinema).not.toHaveBeenCalled();
  });

  it("denies every virtual cinema management operation before reading, issuing or writing a token", async () => {
    vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
    const read = vi.spyOn(repo, "getAccountSetting");
    const issue = vi.spyOn(repo, "setAccountSettingIfAbsent");
    const write = vi.spyOn(repo, "setSettingIfAbsent");
    for (const action of [
      () => actions.setVirtualEmbyEnabledAction(false), () => actions.setVirtualEmbyEnabledAction(true),
      () => actions.regenerateVirtualEmbyTokenAction(), () => actions.getVirtualEmbyTokenAction(),
    ]) expect(await action()).toMatchObject({ ok: false });
    expect(read).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(repo.setAccountSetting).not.toHaveBeenCalled();
    expect(repo.setSetting).not.toHaveBeenCalled();
  });

  it("rejects duplicate slots and stale schedule or concurrency edits without overwriting newer changes", async () => {
    fixtures.canManageCinema.mockResolvedValue(true);
    for (const invalid of [[], ["00:00", "00:00"], ["24:00"], ["06:60"], ["01:00","02:00","03:00","04:00","05:00","06:00","07:00"]]) {
      expect((await actions.saveDailySweepTimesAction(invalid, null)).success).toBe(false);
    }
    expect(repo.setSetting).not.toHaveBeenCalled();
    const first = await actions.saveDailySweepTimesAction(["23:59", "00:00"], null);
    expect(first).toMatchObject({ success: true, revision: expect.any(String) });
    expect(await repo.getSetting("daily_sweep_times")).toBe('["00:00","23:59"]');
    const preset = await actions.saveDailySweepTimesAction(["06:00", "21:00"], first.revision!);
    expect(preset.success).toBe(true);
    await repo.setSetting("daily_sweep_times", '["08:15"]');
    expect(await actions.saveDailySweepTimesAction(["00:00", "23:59"], preset.revision!)).toMatchObject({ success: false, conflict: true });
    expect(await repo.getSetting("daily_sweep_times")).toBe('["08:15"]');
    const changes = await Promise.all([2, 4].map(value => actions.savePatrolConcurrencyAction(value, null)));
    expect(changes.map(r => r.success).sort()).toEqual([false, true]);
    expect(await repo.getSetting("patrol_max_concurrent_runs")).toEqual(String(changes[0]!.success ? 2 : 4));
  });

  it("lets an authorized cinema host change patrol times", async () => {
    fixtures.canManageCinema.mockResolvedValue(true);
    await expect(actions.saveDailySweepTimesAction(["06:00", "09:00"])).resolves.toEqual({ success: true });
    expect(await repo.getSetting("daily_sweep_times")).toBe('["06:00","09:00"]');
  });
});
