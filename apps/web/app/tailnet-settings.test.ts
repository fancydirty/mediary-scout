import { afterEach, expect, it, vi } from "vitest";
import {
  clearTmdbApiKeyAction,
  regenerateVirtualEmbyTokenAction,
  removeConnectorAction,
  setVirtualEmbyEnabledAction,
  unbindStorageAction,
} from "./actions";
import { saveAutoUpdateAction, startUpdateAction } from "./update-actions";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-mediary-remote": "tailscale" }) }));
vi.mock("../lib/workflow-runtime", () => ({
  requireAuthenticatedAccountId: async () => "acct_default",
  getWorkflowRepository: () => {
    throw new Error("should not reach host settings");
  },
}));
vi.mock("../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: async () => true }));
vi.mock("../lib/update-view-server", () => ({ loadUpdateView: async () => ({ available: { tag: "test" } }) }));
vi.mock("../lib/updater-client", () => ({
  requestUpdate: async () => {
    throw new Error("should not reach updater");
  },
}));
afterEach(() => vi.unstubAllEnvs());

it("blocks host settings at the Server Action boundary even with an owner's browser session", async () => {
  vi.stubEnv("MEDIA_TRACK_TAILNET", "1");
  for (const access of [
    () => setVirtualEmbyEnabledAction(false),
    () => regenerateVirtualEmbyTokenAction(),
    () => unbindStorageAction("owned"),
    () => removeConnectorAction("test"),
    () => clearTmdbApiKeyAction(),
    () => startUpdateAction("test"),
    () => saveAutoUpdateAction(true, "04:00"),
  ])
    await expect(access()).rejects.toThrow("局域网");
});
