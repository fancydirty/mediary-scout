import { bindTestMembership } from "../../../../lib/sync/test-membership";
import { InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY } from "@media-track/workflow";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, PUT } from "./route";
import { CINEMA_MANAGED_MESSAGE } from "../../../../lib/sync/access";

const { getAgentApiToken } = vi.hoisted(() => ({
  getAgentApiToken: vi.fn<() => Promise<string | null>>(),
}));
const accountId = "acct_cinema_owner";
let repo: InMemoryWorkflowRepository;

vi.mock("next/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/server")>(),
  connection: async () => undefined,
}));
vi.mock("../../../../lib/agent-api/auth", async load => ({
  ...await load<typeof import("../../../../lib/agent-api/auth")>(), getAgentApiToken,
}));
vi.mock("../../../../lib/workflow-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/workflow-runtime")>();
  return {
    ...actual,
    getWorkflowRepository: () => repo,
    getAccountScopedSettings: (id: string) => actual.getAccountScopedSettings(id, repo),
  };
});

function request(method: "GET" | "PUT", body?: unknown, authenticated = true) {
  return new NextRequest("http://localhost/api/agent/config", {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(authenticated ? { headers: { authorization: "Bearer config-fixture" } } : {}),
  });
}

const member = {
  enabled: true,
  role: "primary",
  deviceId: "local",
  cinema: { rev: 2, hostId: "remote", standbyIds: [] as string[] },
};

async function setMembership(config: typeof member & { cinema: { times?: string[] }; evictionNotice?: { quarantined: boolean } }) {
  const { hostId, standbyIds, times } = config.cinema;
  bindTestMembership(repo, !config.enabled ? "quarantined" : hostId === config.deviceId ? "host"
    : standbyIds.includes(config.deviceId) ? "standby" : "viewer");
  await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ ...config, managed: true }));
  if (times) await repo.upsertSyncStateRecord({ accountId, coll: "lease", logicalKey: "patrol", localHash: "h", pushedHash: "h",
    remoteRev: 1, updatedAt: new Date().toISOString(), envelopeJson: JSON.stringify({
      deviceId: hostId, logicalKey: "patrol", deleted: false, payload: { holderDeviceId: hostId, times, hostEpoch: 1 },
    }) });
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "");
  getAgentApiToken.mockResolvedValue("config-fixture");
  repo = new InMemoryWorkflowRepository();
  await repo.createAccount({
    id: accountId, username: "cinema-owner", groupId: null, isOwner: true,
    passwordHash: "unused", createdAt: "2026-12-13T00:00:00Z",
  });
});

afterEach(() => vi.unstubAllEnvs());

describe("agent config permissions", () => {
  it.each([
    ["viewing", member],
    ["standby", { ...member, cinema: { ...member.cinema, standbyIds: ["local"] } }],
    ["removed", { ...member, enabled: false, evictionNotice: { quarantined: true } }],
  ])("rejects a mixed request on a %s device before changing either setting", async (_role, config) => {
    await setMembership(config);
    await repo.setSetting("daily_sweep_times", '["06:00","19:00"]');
    await repo.setAccountSetting(accountId, "quality_preference", "medium");

    const result = await PUT(request("PUT", { qualityPreference: "high", dailySweepTime: "08:00" }));

    expect(result.status).toBe(403);
    expect(await result.json()).toEqual({ error: CINEMA_MANAGED_MESSAGE, field: "dailySweepTime" });
    expect(await repo.getAccountSetting(accountId, "quality_preference")).toBe("medium");
    expect(await repo.getSetting("daily_sweep_times")).toBe('["06:00","19:00"]');
    expect(await repo.getSetting("daily_sweep_time")).toBeNull();
  });

  it("persists all three personal preferences and reads them back", async () => {
    await setMembership(member);
    const preferences = { qualityPreference: "high", selectionPreference: "优先选择内嵌字幕", preferredLanguage: "日本語" };
    const response = await PUT(request("PUT", preferences));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      updated: Object.keys(preferences), config: preferences,
    });
  });

  it("preserves the bearer and demo guards", async () => {
    expect((await PUT(request("PUT", { qualityPreference: "high" }, false))).status).toBe(401);
    getAgentApiToken.mockResolvedValueOnce(null);
    expect((await PUT(request("PUT", { qualityPreference: "high" }))).status).toBe(404);
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    expect((await PUT(request("PUT", { qualityPreference: "high" }))).status).toBe(403);
    expect(await repo.getAccountSetting(accountId, "quality_preference")).toBeNull();
  });

  it("exposes the first effective patrol time through the legacy GET field", async () => {
    await repo.setSetting("daily_sweep_time", "05:00");
    await repo.setSetting("daily_sweep_times", '["19:00","07:00"]');
    const response = await GET(request("GET"));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dailySweepTime: "07:00" });
  });

  it.each([[], ["local"]].map(standbyIds => ({ standbyIds })))(
    "shows the cinema schedule and ignores the dormant standalone model on a paired device ($standbyIds)",
    async ({ standbyIds }) => {
      await repo.setSetting("daily_sweep_times", '["23:00"]');
      await repo.setAccountSetting(accountId, "llm_base_url", "https://old.example.test/v1");
      await repo.setAccountSetting(accountId, "llm_model_id", "old-model");
      await setMembership({ ...member, cinema: { ...member.cinema, times: ["07:05", "20:05"], standbyIds } });
      const response = await GET(request("GET"));
      expect(response.status).toBe(200);
      const config = await response.json();
      expect(config.dailySweepTime).toBe("07:05");
      expect(config.llm.modelId).not.toBe("old-model");
      expect(config.llm.baseURL).not.toBe("https://old.example.test/v1");
      expect(await repo.getSetting("daily_sweep_times")).toBe('["23:00"]');
    });

  it("updates the effective patrol slots through a host's legacy PUT", async () => {
    await setMembership({ ...member, role: "follower", cinema: { ...member.cinema, hostId: "local" } });
    await repo.setSetting("daily_sweep_times", '["06:00","19:00"]');

    const response = await PUT(request("PUT", { dailySweepTime: "08:15" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      updated: ["dailySweepTime"], config: { dailySweepTime: "08:15" },
    });
    expect(await repo.getSetting("daily_sweep_times")).toBe('["08:15","19:00"]');
  });
});
