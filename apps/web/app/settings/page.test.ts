import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { Suspense, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCinemaRole } from "../../lib/sync/access";
import { loadSettingsAttentionSummary, markSettingsAttentionSeen } from "../../lib/settings-attention-server";
import SettingsPage from "./page";

const ACCOUNT_ID = "acct_settings_test";
const state = vi.hoisted(() => ({
  demo: false,
  isOwner: false,
  repo: null as InMemoryWorkflowRepository | null,
  modelEnv: {} as Record<string, string>,
  redirect: vi.fn((path: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT:${path}`), { digest: `NEXT_REDIRECT;replace;${path};307;` });
  }),
  resolveGlobalWorkspace: vi.fn(async () => ({ activeStorageId: "sto_1" })),
  getHasSpaceAttention: vi.fn(async () => false),
}));

const requestHeaders = vi.hoisted(() => ({ value: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => requestHeaders.value }));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("next/navigation", () => ({
  redirect: (path: string) => state.redirect(path),
}));

vi.mock("../../lib/demo-mode", () => ({
  isDemoMode: () => state.demo,
}));

vi.mock("../../lib/settings-attention-server", () => ({
  loadSettingsAttentionSummary: vi.fn(async () => ({ count: 0, severity: null, items: [] })),
  markSettingsAttentionSeen: vi.fn(),
  resolveCurrentIsOwner: vi.fn(async () => state.isOwner),
}));

vi.mock("../../lib/cinema-library", () => ({
  getHasSpaceAttention: () => state.getHasSpaceAttention(),
}));

vi.mock("../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../lib/workflow-runtime")>("../../lib/workflow-runtime");
  return {
    ...actual,
    resolveGlobalWorkspace: () => state.resolveGlobalWorkspace(),
    getCurrentAccountId: async () => ACCOUNT_ID,
    getWorkflowRepository: () => state.repo!,
    getAccountScopedSettings: (accountId: string) => actual.getAccountScopedSettings(accountId, state.repo!),
    resolveAgentModelConfig: (repo: Parameters<typeof actual.resolveAgentModelConfig>[0]) =>
      actual.resolveAgentModelConfig(repo, { NODE_ENV: "test", ...state.modelEnv }),
    getJevInheritedBaseUrl: () => actual.getJevInheritedBaseUrl(state.repo!, { NODE_ENV: "test" }),
    getJevBaseUrlOverride: (accountId: string) => actual.getJevBaseUrlOverride(accountId, state.repo!),
  };
});

vi.mock("../../components/cinema-shell", () => ({
  CinemaShell: ({ children }: { children: unknown }) => children,
}));

type SettingsElement = ReactElement<Record<string, unknown>>;

function findSettingsElement(node: unknown, matches: (el: SettingsElement) => boolean): SettingsElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const el = findSettingsElement(child, matches);
      if (el) return el;
    }
  }
  if (!isValidElement<Record<string, unknown>>(node)) return;
  if (matches(node)) return node;
  return findSettingsElement(node.props.children, matches)
    ?? findSettingsElement(node.props.services, matches)
    ?? findSettingsElement(node.props.playback, matches);
}

describe("SettingsPage top-level fail-closed auth gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.demo = false;
    state.isOwner = false;
  });

  it("redirects unauthenticated remote callers (forged/expired cookie) to /login before loading workspace or sections", async () => {
    const pageEl = SettingsPage({ searchParams: Promise.resolve({}) });
    const shell = (pageEl as { props?: { children?: { type: (p: unknown) => Promise<unknown>; props: unknown } } })
      .props?.children;
    if (!shell || typeof shell.type !== "function") {
      throw new Error("Expected Suspense to wrap SettingsWorkspaceShell");
    }

    await expect(shell.type(shell.props)).rejects.toThrow("NEXT_REDIRECT:/login");
    expect(state.redirect).toHaveBeenCalledWith("/login");
    expect(state.resolveGlobalWorkspace).not.toHaveBeenCalled();
  });

  it("allows authenticated owner/LAN callers to render SettingsWorkspaceShell", async () => {
    state.isOwner = true;
    const pageEl = SettingsPage({ searchParams: Promise.resolve({}) });
    const shell = (pageEl as { props?: { children?: { type: (p: unknown) => Promise<unknown>; props: unknown } } })
      .props?.children;
    if (!shell || typeof shell.type !== "function") {
      throw new Error("Expected Suspense to wrap SettingsWorkspaceShell");
    }

    await shell.type(shell.props);
    expect(state.redirect).not.toHaveBeenCalled();
    expect(state.resolveGlobalWorkspace).toHaveBeenCalledTimes(1);
  });

  it("allows demo mode without redirecting to /login", async () => {
    state.demo = true;
    state.isOwner = false;
    const pageEl = SettingsPage({ searchParams: Promise.resolve({}) });
    const shell = (pageEl as { props?: { children?: { type: (p: unknown) => Promise<unknown>; props: unknown } } })
      .props?.children;
    if (!shell || typeof shell.type !== "function") {
      throw new Error("Expected Suspense to wrap SettingsWorkspaceShell");
    }

    await shell.type(shell.props);
    expect(state.redirect).not.toHaveBeenCalled();
    expect(state.resolveGlobalWorkspace).toHaveBeenCalledTimes(1);
  });
});

describe("SettingsPage sync slot", () => {
  it("shows every host tab through verified Tailscale",async()=>{
    state.demo = false;
    state.repo = new InMemoryWorkflowRepository();
    const {stampTailnetHeaders} = await import("../../lib/tailnet-media");
    const values:Record<string,string>={};
    stampTailnetHeaders(values,"direct");
    requestHeaders.value=new Headers(values);
    try {
      const page = SettingsPage({searchParams:Promise.resolve({})});
      const component = findSettingsElement(page,el=>typeof el.type==="function" && el.type.name==="DeviceSettingsTabs");
      if(!component || typeof component.type!=="function") throw new Error("Expected device tabs");
      const full = await (component.type as (props: unknown)=>Promise<ReactElement>)(component.props);
      expect(full.props).toMatchObject({viewer:false,drives:expect.anything(),sync:expect.anything(),patrol:expect.anything(),update:expect.anything()});
    } finally { requestHeaders.value=new Headers(); }
  });

  it("streams SyncSection into the owner tabs with a non-content placeholder", async () => {
    state.demo = false;
    state.repo = new InMemoryWorkflowRepository();
    const { SettingsTabs } = await import("../../components/settings-tabs");
    const { SyncSection } = await import("../../components/settings/sync-section");
    vi.clearAllMocks();
    const page = SettingsPage({ searchParams: Promise.resolve({ w: "sto_1" }) });
    const boundary = findSettingsElement(page, el => typeof el.type === "function" && el.type.name === "DeviceSettingsTabs");
    if (!boundary || typeof boundary.type !== "function") throw new Error("Expected request-time device settings");
    const rendered = await (boundary.type as (props: unknown) => Promise<ReactElement>)(boundary.props);
    const tabs = findSettingsElement(rendered, el => el.type === SettingsTabs);
    await expect(tabs?.props.attention).resolves.toEqual([]);
    expect(loadSettingsAttentionSummary).toHaveBeenCalledExactlyOnceWith({ w: "sto_1" });
    expect(markSettingsAttentionSeen).toHaveBeenCalledOnce();
    expect(loadSettingsAttentionSummary).toHaveBeenCalledBefore(vi.mocked(markSettingsAttentionSeen));
    const slot = tabs?.props.sync;
    if (!isValidElement<{ children: unknown; fallback: ReactElement }>(slot)) throw new Error("Expected sync slot");
    expect(slot.type).toBe(Suspense);
    expect(findSettingsElement(slot, (el) => el.type === SyncSection)).toBeDefined();
    expect(renderToStaticMarkup(slot.props.fallback)).toContain("data-settings-placeholder");
  });

  it.each(["standby", "viewer"] as const)("keeps a legacy %s quarantined until migration", async role => {
    state.demo = false;
    state.repo = new InMemoryWorkflowRepository();
    await state.repo.setAccountSetting(ACCOUNT_ID, "sync:v1:local_config", JSON.stringify({
      enabled: true, deviceId: "b", role: "follower", cinema: { hostId: "a", standbyIds: role === "standby" ? ["b"] : [] },
    }));
    expect(await getCinemaRole(ACCOUNT_ID, state.repo)).toBe("quarantined");
    const { SettingsTabs } = await import("../../components/settings-tabs");
    const page = SettingsPage({ searchParams: Promise.resolve({}) });
    const boundary = findSettingsElement(page, el => typeof el.type === "function" && el.type.name === "DeviceSettingsTabs");
    if (!boundary || typeof boundary.type !== "function") throw new Error("Missing device boundary");
    const rendered = await (boundary.type as (p: unknown) => Promise<ReactElement>)(boundary.props);
    const tabs = findSettingsElement(rendered, el => el.type === SettingsTabs)!;
    expect(tabs.props).toMatchObject({ drives: null, patrol: null, viewer: true });
    expect(tabs.props).not.toHaveProperty("services");
    expect(findSettingsElement(tabs.props.cue, el => typeof el.type === "function" && el.type.name === "CompanionChannelsSection")).toBeUndefined();
    expect(findSettingsElement(tabs.props.cue, el => typeof el.type === "function" && el.type.name === "LlmConfigSection")).toBeUndefined();
    expect(findSettingsElement(tabs.props.cue, el => typeof el.type === "function" && el.type.name === "CuePrivacySettings")).toBeDefined();
    for (const name of ["AccessPasswordSection", "RemoteAccessSection"]) {
      expect(findSettingsElement(tabs.props.update, el => typeof el.type === "function" && el.type.name === name)).toBeUndefined();
    }
  });

  it.each([true, false])("uses the device at request time for settings and skips Emby controls on desktop (%s)", async desktop => {
    const { PlaybackPreferences } = await import("../../components/settings/playback-preferences");
    const { MediaServerRefreshSection } = await import("../../components/settings/media-server-refresh-section");
    state.demo = false;
    state.repo = new InMemoryWorkflowRepository();
    await state.repo.setSetting("desktop_autoplay_next", "0");
    await state.repo.setSetting("virtual_emby_enabled", "1");
    const page = SettingsPage({ searchParams: Promise.resolve({}) });
    vi.stubEnv("MEDIA_TRACK_DESKTOP", desktop ? "1" : "0");
    try {
      const section = findSettingsElement(page, el => typeof el.type === "function" && el.type.name === "PlaybackSection");
      if (!section || typeof section.type !== "function") throw new Error("Expected playback section");
      const content = await (section.type as (props: unknown) => Promise<ReactElement>)(section.props);
      const player = findSettingsElement(content, el => el.type === PlaybackPreferences);
      const access = findSettingsElement(content, el => typeof el.type === "function" && el.type.name === "RemoteAccessSection");
      expect(access).toBeUndefined();
      const tabs = findSettingsElement(page, el => typeof el.type === "function" && el.type.name === "DeviceSettingsTabs");
      if (!tabs || typeof tabs.type !== "function") throw Error("Missing request-time device gate");
      const allowed = await (tabs.type as (props: unknown) => Promise<SettingsElement>)(tabs.props);
      for (const name of ["AccessPasswordSection", "RemoteAccessSection", "UpdateSection"]) {
        expect(findSettingsElement(allowed.props.update, el => typeof el.type === "function" && el.type.name === name), name).toBeDefined();
      }
      const virtual = findSettingsElement(content, el => typeof el.type === "function" && el.type.name === "VirtualEmbySection");
      const external = findSettingsElement(content, el => el.type === MediaServerRefreshSection);
      expect(player?.props.desktop).toBe(desktop);
      if (desktop) expect(player?.props.autoplayNext).toBe(false);
      expect(!!virtual).toBe(!desktop);
      expect(!!external?.props.configuredOnly).toBe(desktop);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("selects the readonly content at request time, not when constructing the shell", async () => {
    state.demo = false;
    const page = SettingsPage({ searchParams: Promise.resolve({ w: "test", tab: "sync" }) });
    state.demo = true;
    const mode = findSettingsElement(page, (el) => typeof el.type === "function" && el.type.name === "SettingsModeContent");
    if (!mode || typeof mode.type !== "function") throw new Error("Expected request-time settings mode gate");
    const result = await (mode.type as (props: unknown) => Promise<ReactElement>)(mode.props);
    expect(renderToStaticMarkup(result)).toContain("这是只读演示站");
    expect(renderToStaticMarkup(result)).not.toContain("多端同步");
  });
});

describe("SettingsPage main model form", () => {
  beforeEach(() => {
    state.demo = false;
    state.isOwner = true;
    state.repo = new InMemoryWorkflowRepository();
    state.modelEnv = {};
  });

  async function renderMainModelForm() {
    const { LlmConfigForm } = await import("../../components/llm-config-form");
    const page = SettingsPage({ searchParams: Promise.resolve({}) });
    const section = findSettingsElement(page, (el) => typeof el.type === "function" && el.type.name === "LlmConfigSection");
    if (!section || typeof section.type !== "function") throw new Error("Expected LlmConfigSection in SettingsTabs");
    const tree = await (section.type as (props: unknown) => Promise<unknown>)(section.props);
    const block = findSettingsElement(tree, (el) => el.props.name === "主模型");
    expect(block).toBeDefined();
    expect(block?.props.id).toBe("llm");
    expect(block?.props.collapsible).not.toBe(true);
    expect(block?.props.headerAction).toBeUndefined();
    return findSettingsElement(block, (el) => el.type === LlmConfigForm);
  }

  it.each([
    ["", "", "kilo-auto/free", false],
    ["https://api.kilo.ai/api/gateway", "reflection/beam-free", "kilo-auto/free", false],
    ["https://api.kilo.ai/api/gateway", "nvidia/nemotron-3.5-lightning:free", "nvidia/nemotron-3.5-lightning:free", false],
    ["https://api.deepseek.com/v1", "deepseek-flash", "deepseek-flash", true],
  ])("prefills %s / %s and omits the restore button", async (baseURL, storedModel, modelId, apiKeySet) => {
    const repo = state.repo!;
    await repo.setAccountSetting(ACCOUNT_ID, "llm_base_url", baseURL);
    await repo.setAccountSetting(ACCOUNT_ID, "llm_model_id", storedModel);
    await repo.setAccountSetting(ACCOUNT_ID, "llm_api_key", "sk-private-test-key");

    const form = await renderMainModelForm();
    expect(form?.props).toMatchObject({
      baseURL: baseURL || "https://api.kilo.ai/api/gateway",
      modelId,
      apiKeySet,
    });
  });

  it("prefills the current inherited free selection without treating it as a DB override", async () => {
    const baseURL = "https://api.kilo.ai/api/gateway";
    state.modelEnv = { AGENT_MODEL_BASE_URL: baseURL, AGENT_MODEL_ID: "vendor/one:free" };
    expect((await renderMainModelForm())?.props).toMatchObject({ baseURL, modelId: "vendor/one:free", apiKeySet: false });

    state.modelEnv.AGENT_MODEL_ID = "vendor/two:free";
    expect((await renderMainModelForm())?.props).toMatchObject({ baseURL, modelId: "vendor/two:free", apiKeySet: false });
    expect(await state.repo!.getAccountSetting(ACCOUNT_ID, "llm_model_id")).toBeNull();
  });

  it("keeps the inherited paid model out of the editable DB field but available for probing", async () => {
    const baseURL = "https://api.kilo.ai/api/gateway";
    await state.repo!.setAccountSetting(ACCOUNT_ID, "llm_base_url", baseURL);
    state.modelEnv = { AGENT_MODEL_ID: "vendor/paid" };
    expect((await renderMainModelForm())?.props).toMatchObject({ baseURL, modelId: "", hasEffectiveConfig: true });
  });
});
