import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID as account, InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY } from "@media-track/workflow";
import { shouldOfferCinemaSetup, CINEMA_STARTED_KEY } from "./cinema-start";

afterEach(() => vi.unstubAllEnvs());

it("offers an explicit first-use choice once, without enabling sync or contacting a server", async () => {
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("PAN115_COOKIE", "");
  const repo = new InMemoryWorkflowRepository();
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(true);
  expect(await shouldOfferCinemaSetup(repo, "acct_unauthenticated")).toBe(false);
  await repo.setAccountSetting(account, CINEMA_STARTED_KEY, "1");
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  expect(await repo.getAccountSetting(account, SYNC_LOCAL_CONFIG_KEY)).toBeNull();
});

it.each(["enabled", "quarantined", "drive", "service", "prior-settings", "demo", "legacy-cookie"] as const)(
  "keeps a %s installation on the existing path", async scenario => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", scenario === "demo" ? "1" : "0");
    vi.stubEnv("PAN115_COOKIE", scenario === "legacy-cookie" ? "local-test" : "");
    const repo = new InMemoryWorkflowRepository();
    if (scenario === "enabled" || scenario === "quarantined") {
      await repo.setAccountSetting(account, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: scenario === "enabled", evictionNotice: { quarantined: scenario !== "enabled" } }));
    } else if (scenario === "drive") {
      await repo.upsertConnectedStorage({ id: "drive", provider: "pan123", providerUid: "fixture", accountId: account, payload: {}, createdAt: new Date().toISOString() });
    } else if (scenario === "service") await repo.setAccountSetting(account, "llm_base_url", "https://model.example.com");
    else if (scenario === "prior-settings") await repo.setSetting("desktop_autoplay_next", "0");
    expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  });
