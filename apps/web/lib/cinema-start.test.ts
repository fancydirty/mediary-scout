import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteWorkflowRepository, DEFAULT_ACCOUNT_ID as account, InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY } from "@media-track/workflow";
import { shouldOfferCinemaSetup, CINEMA_STARTED_KEY } from "./cinema-start";
import { bindTestMembership } from "./sync/test-membership";
import { MOUNT_KEY } from "./sync/v2";
import { managedFor } from "./sync/v2-access";
import { createProfile } from "./sync/v2-runtime";

beforeEach(() => {
  vi.stubEnv("MEDIA_TRACK_DESKTOP", undefined);
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_SESSION_SECRET", "");
  vi.stubEnv("PAN115_COOKIE", "");
});

afterEach(() => vi.unstubAllEnvs());

it("offers setup on a fresh NAS with the seeded default owner until a password is initialized", async () => {
  const local = createSqliteWorkflowRepository({ path: ":memory:" });
  const repo = createProfile(() => local);
  try {
    expect(await repo.listAccounts()).toMatchObject([{ id: account, username: "default", passwordHash: "", isOwner: true }]);
    expect(await shouldOfferCinemaSetup(repo, account)).toBe(true);
    expect(await repo.setInitialPassword(account, "saved-hash")).toBe(true);
    expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  } finally { local.close(); }
});

it("keeps an adopted NAS owner out of setup after the password is cleared", async () => {
  const repo = createSqliteWorkflowRepository({ path: ":memory:" });
  try {
    await repo.adoptDefaultAccount({ username: "owner", passwordHash: "saved-hash" });
    await repo.setAccountPassword(account, "");
    expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  } finally { repo.close(); }
});

it("skips setup for an empty default account on a multi-account NAS", async () => {
  const repo = createSqliteWorkflowRepository({ path: ":memory:" });
  try {
    const other = "acct_other";
    const createdAt = "2026-01-01T00:00:00.000Z";
    await repo.createAccount({ id: other, username: "other", passwordHash: "", isOwner: false, groupId: null, createdAt });
    expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
    await repo.setAccountSetting(other, "preferred_language", "zh");
    await repo.upsertConnectedStorage({ id: "d", accountId: other, provider: "quark", providerUid: "other", payload: {}, createdAt });
    expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  } finally { repo.close(); }
});

it("detects a migrated drive even when its account row is missing", async () => {
  const repo = new InMemoryWorkflowRepository();
  await repo.upsertConnectedStorage({ id: "d", accountId: "acct_other", provider: "quark", providerUid: "other",
    payload: {}, createdAt: "2026-01-01T00:00:00.000Z" });
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
});

it("recognizes the instance session secret override before a login writes any settings", async () => {
  vi.stubEnv("MEDIA_TRACK_SESSION_SECRET", "configured");
  expect(await shouldOfferCinemaSetup(new InMemoryWorkflowRepository(), account)).toBe(false);
});

it.each(["session_secret", "mediary_v2_upgraded_from_v1", "pan115.cookie", "virtual_emby_server_id", "auto_update_enabled"])(
  "skips NAS setup when the instance already has %s", async key => {
    const repo = new InMemoryWorkflowRepository();
    await repo.setSetting(key, "1");
    expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  });

it("offers an explicit first-use choice once, without enabling sync or contacting a server", async () => {
  const repo = new InMemoryWorkflowRepository();
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(true);
  expect(await shouldOfferCinemaSetup(repo, "acct_unauthenticated")).toBe(false);
  await repo.setAccountSetting(account, CINEMA_STARTED_KEY, "1");
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  expect(await repo.getAccountSetting(account, SYNC_LOCAL_CONFIG_KEY)).toBeNull();
});

it.each([undefined, "0", "1"])("offers setup once on a clean managed profile (MEDIA_TRACK_DESKTOP=%s)", async desktop => {
  vi.stubEnv("MEDIA_TRACK_DESKTOP", desktop);
  const repo = createProfile(() => new InMemoryWorkflowRepository());
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(true);
  expect(managedFor(repo)?.attached).toBe(false);
  await repo.setAccountSetting(account, CINEMA_STARTED_KEY, "1");
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  expect(await repo.getAccountSetting(account, SYNC_LOCAL_CONFIG_KEY)).toBeNull();
});

it.each([undefined, "0", "1"])("skips setup on an attached host (MEDIA_TRACK_DESKTOP=%s)", async desktop => {
  vi.stubEnv("MEDIA_TRACK_DESKTOP", desktop);
  const repo = new InMemoryWorkflowRepository();
  bindTestMembership(repo, "host");
  const read = vi.spyOn(repo, "getAccountSetting");
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

it("restores the NAS mount before checking attachment and keeps a removed device out of setup", async () => {
  const local = new InMemoryWorkflowRepository();
  await local.setAccountSetting(account, MOUNT_KEY, JSON.stringify({ phase: "removed" }));
  const repo = createProfile(() => local);
  expect(managedFor(repo)?.attached).toBe(false);
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  expect(managedFor(repo)?.attached).toBe(true);
});

it("does not start the managed service for signed-out requests or a demo", async () => {
  const repo = createProfile(() => new InMemoryWorkflowRepository());
  const start = vi.spyOn(managedFor(repo)!, "start");
  expect(await shouldOfferCinemaSetup(repo, "")).toBe(false);
  expect(await shouldOfferCinemaSetup(repo, "acct_unauthenticated")).toBe(false);
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  expect(start).not.toHaveBeenCalled();
});

it("keeps a NAS with a tracked title out of setup even after its drive was disconnected", async () => {
  const repo = createProfile(() => new InMemoryWorkflowRepository());
  const now = new Date().toISOString();
  await repo.saveWorkflowRunSnapshot({
    accountId: account, connectedStorageId: "old-drive",
    title: { id: "tv", tmdbId: 1, type: "tv", title: "Series", originalTitle: "Series", year: 2026, aliases: [] },
    season: { id: "s1", mediaTitleId: "tv", seasonNumber: 1, status: "active", qualityPreference: "4K",
      storageDirectoryId: "dir", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata" },
    workflowRun: { id: "run", kind: "type2_init", status: "succeeded", trackedSeasonId: "s1",
      startedAt: now, finishedAt: now, auditEvents: [] },
    episodes: [{ trackedSeasonId: "s1", episodeCode: "S01E01", title: "Episode 1", airDate: null,
      airStatus: "aired", metadataStatus: "confirmed", obtained: true, verifiedFileIds: ["file"] }],
    resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
  });
  expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
});

it.each(["enabled", "quarantined", "drive", "service", "prior-settings", "message", "demo", "legacy-cookie"] as const)(
  "keeps a %s installation on the existing path", async scenario => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", scenario === "demo" ? "1" : "0");
    vi.stubEnv("PAN115_COOKIE", scenario === "legacy-cookie" ? "local-test" : "");
    const repo = new InMemoryWorkflowRepository();
    bindTestMembership(repo, "standalone");
    if (scenario === "enabled" || scenario === "quarantined") {
      await repo.setAccountSetting(account, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: scenario === "enabled", evictionNotice: { quarantined: scenario !== "enabled" } }));
    } else if (scenario === "drive") {
      await repo.upsertConnectedStorage({ id: "drive", provider: "pan123", providerUid: "fixture", accountId: account, payload: {}, createdAt: new Date().toISOString() });
    } else if (scenario === "message") {
      await repo.appendMuseMessage({ id: "m1", accountId: account, role: "user", partsJson: "[]", channel: "web", createdAt: new Date().toISOString() });
    } else if (scenario === "service") await repo.setAccountSetting(account, "llm_base_url", "https://model.example.com");
    else if (scenario === "prior-settings") await repo.setSetting("desktop_autoplay_next", "0");
    expect(await shouldOfferCinemaSetup(repo, account)).toBe(false);
  });
