import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";
import { stampTailnetHeaders } from "../lib/tailnet-media";
import { clearTmdbApiKeyAction, connectGuangYaAction, connectPan123TokenAction, connectQuarkAction, connectTianyiSsonAction, connectUcAction, regenerateVirtualEmbyTokenAction, removeConnectorAction,
  setVirtualEmbyEnabledAction, unbindStorageAction } from "./actions";
import { saveAutoUpdateAction, startUpdateAction } from "./update-actions";
import { getWorkflowRepository, TMDB_API_KEY_SETTING_KEY } from "../lib/workflow-runtime";

const state = vi.hoisted(() => ({ headers: new Headers(), update: vi.fn(async () => ({ok:true})) }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => state.headers }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../lib/update-view-server", () => ({ loadUpdateView: async () => ({ available: { tag: "test" } }) }));
vi.mock("../lib/updater-client", () => ({
  requestUpdate: state.update,
  isReleaseCommit: (value: unknown) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value),
}));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each(["direct", "peer-relay", "private-derp", "derp", "unknown"])("grants host actions only after verification, independent of the %s media path", async path => {
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE","0");
  const repo = getWorkflowRepository();
  await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, TMDB_API_KEY_SETTING_KEY, "placeholder");
  const raw = { host: "100.77.1.9", "x-mediary-remote":"tailscale", "x-mediary-route":path };
  state.headers = new Headers(raw);
  expect((await setVirtualEmbyEnabledAction(false)).ok).toBe(false);
  expect((await regenerateVirtualEmbyTokenAction()).ok).toBe(false);
  expect((await unbindStorageAction("owned")).ok).toBe(false);
  expect((await removeConnectorAction("test")).ok).toBe(false);
  expect((await clearTmdbApiKeyAction()).success).toBe(false);
  expect((await startUpdateAction("test")).ok).toBe(false);
  expect((await saveAutoUpdateAction(true,"04:00")).ok).toBe(false);
  expect(await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, TMDB_API_KEY_SETTING_KEY)).toBe("placeholder");
  expect(state.update).not.toHaveBeenCalled();
  const connectResults = [
    await connectQuarkAction("cookie"),
    await connectUcAction("cookie"),
    await connectGuangYaAction("access", "refresh"),
    await connectTianyiSsonAction("sson"),
    await connectPan123TokenAction("token"),
  ];
  for (const res of connectResults) {
    expect(res.ok).toBe(false);
    expect(res.message, JSON.stringify(connectResults)).toContain("未登录");
  }
  stampTailnetHeaders(raw,path);
  state.headers = new Headers(raw);
  expect((await clearTmdbApiKeyAction()).success).toBe(true);
  expect(await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, TMDB_API_KEY_SETTING_KEY)).toBe("");
  expect((await setVirtualEmbyEnabledAction(false)).ok).toBe(true);
  expect((await saveAutoUpdateAction(true,"04:00")).ok).toBe(true);
  expect((await startUpdateAction("test")).ok).toBe(true);
  expect(state.update).toHaveBeenCalledTimes(1);
});
