import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const state = vi.hoisted(() => ({
  isOwner: false,
  getAccountScopedSettings: vi.fn(),
  readMediaServerConfig: vi.fn(),
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: vi.fn(async () => state.isOwner),
}));

vi.mock("../../lib/workflow-runtime", () => ({
  getCurrentAccountId: vi.fn(async () => (state.isOwner ? "acct_default" : "acct_unauthenticated")),
  getAccountScopedSettings: (...args: unknown[]) => state.getAccountScopedSettings(...args),
}));

vi.mock("@media-track/workflow", async () => {
  const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
  return {
    ...actual,
    readMediaServerConfig: (...args: unknown[]) => state.readMediaServerConfig(...args),
  };
});

vi.mock("../media-server-refresh-form", () => ({
  MediaServerRefreshForm: ({ initial }: { initial: { embyUrl: string } }) =>
    `FORM:${initial.embyUrl}`,
}));

describe("MediaServerRefreshSection fail-closed auth guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.isOwner = false;
    state.getAccountScopedSettings.mockReturnValue({
      getSetting: vi.fn(async (key: string) =>
        key === "media_server_emby_url" ? "http://192.168.1.99:8096" : null,
      ),
    });
    state.readMediaServerConfig.mockResolvedValue({
      emby: { url: "http://192.168.1.99:8096", apiKey: "secret" },
    });
  });

  it("returns null without reading global settings or env vars for unauthenticated remote callers", async () => {
    state.isOwner = false;
    const { MediaServerRefreshSection } = await import("./media-server-refresh-section");
    const result = await MediaServerRefreshSection();
    expect(result).toBeNull();
    expect(state.getAccountScopedSettings).not.toHaveBeenCalled();
    expect(state.readMediaServerConfig).not.toHaveBeenCalled();
  });

  it("hides setup on a new desktop but keeps already configured destinations editable", async () => {
    state.isOwner = true;
    const { MediaServerRefreshSection } = await import("./media-server-refresh-section");
    expect(await MediaServerRefreshSection({ configuredOnly: true })).not.toBeNull();
    state.getAccountScopedSettings.mockReturnValue({ getSetting: vi.fn(async () => null) });
    state.readMediaServerConfig.mockResolvedValue({});
    expect(await MediaServerRefreshSection({ configuredOnly: true })).toBeNull();
    expect(await MediaServerRefreshSection()).not.toBeNull();
  });

  it("renders media server refresh settings when caller is authenticated owner/LAN", async () => {
    state.isOwner = true;
    const { MediaServerRefreshSection } = await import("./media-server-refresh-section");
    const el = await MediaServerRefreshSection();
    expect(el).not.toBeNull();
    const html = renderToStaticMarkup(el as React.ReactElement);
    expect(html).toContain("同步外部 Emby / Jellyfin / Plex / Webhook");
    expect(html).toContain("已配置");
    expect(html).toContain("http://192.168.1.99:8096");
  });
});
