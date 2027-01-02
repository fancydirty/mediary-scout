import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { revalidatePath } from "next/cache";
import {
  CandidateRegistry,
  createSubtitleProviderFromConfig,
  DEFAULT_ACCOUNT_ID,
  RealResourceProviderV2,
  enqueueUrgentReplaceRequests,
  queueReplaceRequest,
  reserveMovie,
  type ConnectorManifest,
  type WorkflowRepository,
} from "@media-track/workflow";
import { addOrUpdateConnector, listConnectorsForUi, resetConnectorProbeRateLimitForTests, setConnectorEnabled } from "./connector-registry";

vi.mock("next/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/server")>(), connection: async () => undefined,
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("./agent-api/guard", () => ({ agentApiGuard: async () => null }));
vi.mock("./agent-api/owner", () => ({ getOwnerAccountId: async () => "acct_owner" }));

const manifest: ConnectorManifest = {
  protocol: "mediary-connector", protocolVersion: 1, name: "Local suite connector", version: "1.0.0",
  capabilities: { media: ["115", "magnet"], subtitles: "text-v1" },
};
const live = { NODE_ENV: "test", MEDIA_TRACK_WORKFLOW_ADAPTER: "connector" } as const;
const now = "2026-06-01T01:00:00.000Z";
const accountId = DEFAULT_ACCOUNT_ID;

async function attachDrive(repo: WorkflowRepository, provider: "pan115" | "quark" | "pikpak", owner = accountId) {
  if (!(await repo.getAccountById(owner))) await repo.createAccount({
    id: owner, username: owner, groupId: null, passwordHash: "unused", isOwner: true, createdAt: now,
  });
  const id = `cs_${owner}_${provider}`;
  const payload = provider === "pikpak" ? {
    accessToken: "header." + Buffer.from(JSON.stringify({ sub: id })).toString("base64url") + ".test", refreshToken: "pair",
  } : { cookie: "session" };
  await repo.upsertConnectedStorage({ id, accountId: owner, provider, providerUid: id, payload, createdAt: now });
  return id;
}

function probeMedia(media: ConnectorManifest["capabilities"]["media"]) {
  return {
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async () => Response.json({ ...manifest, capabilities: { ...manifest.capabilities, media } }),
  };
}

async function trackedMovie(repo: WorkflowRepository, drive: string, owner = accountId, tmdbId = 1) {
  const titleKey = `tmdb_movie_${tmdbId}`;
  await reserveMovie({
    repository: repo, accountId: owner, connectedStorageId: drive,
    title: { id: titleKey, tmdbId, type: "movie", title: "Film", originalTitle: "Film", year: 2026, aliases: [] },
  });
  return { accountId: owner, drive, titleKey };
}

describe("discovery configuration at the queue and provider boundaries", () => {
  let rt: typeof import("./workflow-runtime");
  let repo: WorkflowRepository;
  beforeEach(async () => {
    vi.stubEnv("MEDIA_TRACK_EXA_MCP", undefined);
    for (const key of ["PANSOU_BASE_URL", "HAISOU_API_KEY", "PROWLARR_BASE_URL", "PROWLARR_API_KEY", "PAN115_COOKIE", "MEDIA_TRACK_115_WRITE_SCOPE_CIDS", "MEDIA_TRACK_115_TEST_ROOT_CID", "MEDIA_TRACK_POSTGRES_URL", "MEDIA_TRACK_DEMO_MODE", "MEDIA_TRACK_SEARCH_PROVIDER"]) vi.stubEnv(key, undefined);
    vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
    vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "connector");
    vi.stubEnv("MEDIA_TRACK_AGENT_ADAPTER", "vercel-ai");
    vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "fake");
    vi.resetModules();
    resetConnectorProbeRateLimitForTests();
    rt = await import("./workflow-runtime");
    repo = rt.getWorkflowRepository();
  });
  afterEach(() => {
    (repo as WorkflowRepository & { close?: () => void }).close?.();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("distinguishes empty registry, subtitle-only, disabled, and incompatible media connectors", async () => {
    await attachDrive(repo, "quark");
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: live })).resolves.toMatchObject({ eligible: false, code: "no_connector_configured" });
    const subtitleOnly = await addOrUpdateConnector(repo, accountId, { baseUrl: "https://subs.example" }, probeMedia([]));
    if (!subtitleOnly.ok) throw new Error(subtitleOnly.message);
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: live })).resolves.toMatchObject({ eligible: false, code: "subtitle_only_connector" });
    await setConnectorEnabled(repo, accountId, subtitleOnly.item.id, false);
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: live })).resolves.toMatchObject({ eligible: false, code: "all_connectors_disabled" });
    await addOrUpdateConnector(repo, accountId, { baseUrl: "https://media.example" }, probeMedia(["115"]));
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: live })).resolves.toMatchObject({ eligible: false, code: "drive_channel_mismatch" });
    await addOrUpdateConnector(repo, accountId, { baseUrl: "https://quark.example" }, probeMedia(["quark"]));
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: live })).resolves.toEqual({ eligible: true, channels: ["quark"] });
  });

  it("admits explicit movie, whole-series and replacement orders with just a drive, without searching at admission", async () => {
    const drive = await attachDrive(repo, "quark");
    const work = await trackedMovie(repo, drive);
    vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "demo");
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network during admission"));
    await expect(rt.queueCandidateTracking("tmdb_movie_1311031", drive, accountId)).resolves.toMatchObject({ status: "queued" });
    await expect(rt.queueCandidateSeries("tmdb_tv_1396_s1", drive, accountId)).resolves.toMatchObject({ status: "queued" });
    await expect(queueReplaceRequest({ repository: repo, work, origin: "user", checkAcquisition: rt.buildReplacementDiscoveryGuard(repo) }))
      .resolves.toMatchObject({ status: "queued" });
    expect(await repo.listActiveWorkflowRuns(accountId)).toHaveLength(3);
    expect(await listConnectorsForUi(repo, accountId)).toEqual([]);
    expect(await rt.resolveDiscoveryEligibility(repo, accountId)).toMatchObject({ eligible: false, code: "no_connector_configured" });
    await repo.setConnectedStorageStatus(drive, "frozen", "expired", now);
    await expect(rt.queueCandidateTracking("tmdb_movie_1311031", drive, accountId)).resolves.toMatchObject({ status: "unsupported", code: "drive_unavailable" });
    expect(network).not.toHaveBeenCalled();
  });

  it("never borrows public search for a patrol, even with a pending replacement and a valid model", async () => {
    const drive = await attachDrive(repo, "pan115");
    const work = await trackedMovie(repo, drive);
    await trackedMovie(repo, drive, accountId, 2);
    await repo.createUserMessage({ ...work, body: "下次再找", episodeTags: ["MOVIE"], now });
    const reserve = vi.spyOn(repo, "reserveWorkflowRun");
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not search"));
    expect(await rt.runScheduledType3({ force: true })).toEqual({ outcomes: [] });
    expect(reserve).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    expect(await repo.listUserMessages(work)).toMatchObject([{ status: "pending" }]);
  });

  it("distinguishes a manual claim from a patrol movie, deferred replacement, or hidden recovery on the same queue", () => {
    const run = (kind: Parameters<typeof rt.isUserDiscoveryRun>[0]["kind"], type: string, origin?: string) =>
      rt.isUserDiscoveryRun({ kind, auditEvents: [{ type, message: "", data: { origin } }] });
    expect(run("type2_init", "tracking_request_queued")).toBe(true);
    expect(run("type1_package_init", "series_init_queued")).toBe(true);
    expect(run("movie_init", "movie_init_queued")).toBe(true);
    expect(run("movie_init", "movie_patrol_scheduled")).toBe(false);
    expect(run("replace_request", "replace_request_queued", "user")).toBe(true);
    expect(run("replace_request", "replace_request_queued", "patrol")).toBe(false);
    expect(run("replace_request", "replace_request_queued")).toBe(false);
    expect(run("replace_request", "workflow_manual_retried")).toBe(true);
    expect(run("type3_monitor", "workflow_manual_retried")).toBe(false);
    expect(run("staging_recovery", "workflow_manual_retried")).toBe(false);
  });

  it("does not relax a missing login, demo or disabled public search", async () => {
    const drive = await attachDrive(repo, "quark");
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    expect(rt.canUseExaMcp()).toBe(false);
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "115");
    await repo.upsertConnectedStorage({ id: drive, accountId, provider: "quark", providerUid: drive, payload: {}, createdAt: now });
    expect(await rt.queueCandidateTracking("tmdb_movie_1311031", drive, accountId))
      .toMatchObject({ status: "unsupported", code: "drive_unavailable" });
    expect(await repo.listActiveWorkflowRuns(accountId)).toHaveLength(0);
  });

  it.each(["pan115", "pikpak"] as const)("allows Prowlarr for %s, keeps pinned Quark separate and excludes frozen drives", async provider => {
    vi.stubEnv("MEDIA_TRACK_EXA_MCP", "0");
    const pan = await attachDrive(repo, provider);
    const quark = await attachDrive(repo, "quark");
    await repo.setAccountSetting(accountId, "prowlarr_base_url", "https://indexer.example");
    await repo.setAccountSetting(accountId, "prowlarr_api_key", "key");
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: live })).resolves.toEqual({ eligible: true, channels: ["magnet"] });
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: live, targetStorageProvider: provider })).resolves.toEqual({ eligible: true, channels: ["magnet"] });
    await expect(rt.queueCandidateTracking("tmdb_movie_1", quark, accountId)).resolves.toMatchObject({ status: "unsupported", code: "drive_channel_mismatch", message: expect.stringContaining("磁力") });
    await repo.setConnectedStorageStatus(pan, "frozen", "expired", now);
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: live })).resolves.toMatchObject({ eligible: false, code: "drive_channel_mismatch" });
    expect((await rt.getWorkerResourceProvider(rt.getAccountScopedSettings(accountId), provider)).constructor.name).toBe("ProwlarrResourceProvider");
    expect(await (await rt.getWorkerResourceProvider(rt.getAccountScopedSettings(accountId), "quark")).search({ keyword: "Movie" })).toMatchObject({ sourceHealth: { errorCode: "NO_SEARCH_SOURCE" } });
  });

  it("requires the default account, legacy cookie and write scope, without a workspace pin", async () => {
    await repo.setSetting("prowlarr_base_url", "https://indexer.example");
    await repo.setSetting("prowlarr_api_key", "key");
    const env = { ...live, PAN115_COOKIE: "\n cookie ", MEDIA_TRACK_115_WRITE_SCOPE_CIDS: "42" };
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: live })).resolves.toMatchObject({ eligible: false, code: "drive_unavailable" });
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env: { ...env, MEDIA_TRACK_115_WRITE_SCOPE_CIDS: " " } })).resolves.toMatchObject({ eligible: false, code: "drive_unavailable" });
    await expect(rt.resolveDiscoveryEligibility(repo, "acct_other", { env })).resolves.toMatchObject({ eligible: false, code: "drive_unavailable" });
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env, targetStorageProvider: "pan115" })).resolves.toMatchObject({ eligible: false, code: "drive_unavailable" });
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env })).resolves.toEqual({ eligible: true, channels: ["magnet"] });
    const refusal = { status: "unsupported", code: "drive_unavailable", message: expect.stringContaining("尚未连接可用网盘") };
    await expect(rt.queueCandidateTracking("tmdb_movie_1", undefined, accountId)).resolves.toEqual(refusal);
    await expect(rt.queueCandidateSeries("tmdb_tv_1_s1", undefined, accountId)).resolves.toEqual(refusal);
    expect(await repo.listActiveWorkflowRuns({ accountId, connectedStorageId: null })).toEqual([]);
  });

  it("recognizes the compose-only 1.x default only for a bound account and honors dismissal", async () => {
    await attachDrive(repo, "quark");
    expect((await rt.hasLegacyDiscoveryConfigHint(accountId, live)).upgradedFromV1).toBeFalsy();
    await repo.setSetting("mediary_v2_upgraded_from_v1", '{"file":"private.snapshot.json.gz"}');
    expect((await rt.hasLegacyDiscoveryConfigHint("other", live)).upgradedFromV1).toBeFalsy();
    expect(await rt.hasLegacyDiscoveryConfigHint(accountId, live)).toEqual({
      upgradedFromV1: true, hasDbLegacy: false, hasEnvLegacy: false,
    });
    // Accounts created strictly after upgradedAt must not see the 1.x upgrade prompt.
    const newAccountId = "acct_post_upgrade";
    await repo.createAccount({
      id: newAccountId, username: newAccountId, groupId: null, passwordHash: "unused", isOwner: false,
      createdAt: "2026-10-02T00:00:00.000Z",
    });
    await repo.upsertConnectedStorage({
      id: "cs_post_upgrade", accountId: newAccountId, provider: "quark", providerUid: "post_upgrade",
      payload: { cookie: "session" }, createdAt: "2026-10-02T00:00:00.000Z",
    });
    await repo.setSetting("mediary_v2_upgraded_from_v1", JSON.stringify({ upgradedAt: "2026-10-01T00:00:00.000Z", file: "p.gz" }));
    expect((await rt.hasLegacyDiscoveryConfigHint(newAccountId, live)).upgradedFromV1).toBeFalsy();
    expect((await rt.hasLegacyDiscoveryConfigHint(accountId, live)).upgradedFromV1).toBe(true);
    await repo.setSetting("mediary_v2_upgraded_from_v1", "2026-10-01T00:00:00.000Z");
    expect((await rt.hasLegacyDiscoveryConfigHint(newAccountId, live)).upgradedFromV1).toBeFalsy();
    expect((await rt.hasLegacyDiscoveryConfigHint(accountId, live)).upgradedFromV1).toBe(true);
    await repo.setSetting("mediary_v2_upgraded_from_v1", '{"file":"private.snapshot.json.gz"}');
    const { dismissLegacyDiscoveryUpgradeHintAction } = await import("../app/actions");
    expect(await dismissLegacyDiscoveryUpgradeHintAction()).toEqual({ ok: true });
    expect((await rt.hasLegacyDiscoveryConfigHint(accountId, live)).upgradedFromV1).toBeFalsy();
    expect(await repo.getSetting("mediary_v2_upgraded_from_v1")).toContain("private.snapshot.json.gz");
  });

  it("hides both legacy hints on dismissal without deleting the settings", async () => {
    await attachDrive(repo, "quark");
    const keys = ["pansou_base_url", "haisou_api_key", "pansou_last_probe"];
    for (const key of keys) {
      await repo.setAccountSetting(accountId, key, " legacy value ");
      await repo.setSetting(key, " global legacy value ");
    }
    await repo.setAccountSetting(accountId, "subdl_api_key", "keep me");
    const env = { ...live, PANSOU_BASE_URL: "https://legacy.example", HAISOU_API_KEY: "legacy-key" };
    await expect(rt.hasLegacyDiscoveryConfigHint(accountId, env)).resolves.toEqual({ hasDbLegacy: true, hasEnvLegacy: true });
    await expect(rt.resolveDiscoveryEligibility(repo, accountId, { env })).resolves.toMatchObject({ eligible: false, code: "no_connector_configured" });
    const provider = await rt.getWorkerResourceProvider(rt.getAccountScopedSettings(accountId), "quark");
    await expect(provider.search({ keyword: "Movie" })).resolves.toMatchObject({ provider: "unconfigured" });

    const { dismissLegacyDiscoveryUpgradeHintAction } = await import("../app/actions");
    await expect(dismissLegacyDiscoveryUpgradeHintAction()).resolves.toEqual({ ok: true });
    expect(revalidatePath).toHaveBeenCalledWith("/settings");
    for (const key of keys) {
      expect(await repo.getAccountSetting(accountId, key)).toBe(" legacy value ");
      expect(await repo.getSetting(key)).toBe(" global legacy value ");
    }
    expect(await repo.getAccountSetting(accountId, "subdl_api_key")).toBe("keep me");
    await expect(rt.hasLegacyDiscoveryConfigHint(accountId, env)).resolves.toEqual({ hasDbLegacy: false, hasEnvLegacy: false });
    await expect(rt.hasLegacyDiscoveryConfigHint(accountId, { ...live, PANSOU_BASE_URL: " " })).resolves.toEqual({ hasDbLegacy: false, hasEnvLegacy: false });
  });

  it("refuses legacy cleanup when the account is not the owner", async () => {
    await repo.setAccountSetting(accountId, "pansou_base_url", "account value");
    await repo.setSetting("haisou_api_key", "global value");
    vi.spyOn(rt, "isAccountOwner").mockResolvedValue(false);
    vi.mocked(revalidatePath).mockClear();
    const { dismissLegacyDiscoveryUpgradeHintAction } = await import("../app/actions");
    await expect(dismissLegacyDiscoveryUpgradeHintAction()).resolves.toMatchObject({ ok: false });
    expect(await repo.getAccountSetting(accountId, "pansou_base_url")).toBe("account value");
    expect(await repo.getSetting("haisou_api_key")).toBe("global value");
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("preserves explicit fake search even with live 115 storage and infers live search only for blank settings", async () => {
    vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "115");
    vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "fake");
    const drives = vi.spyOn(repo, "listConnectedStorages");
    await expect(rt.resolveDiscoveryEligibility(repo, accountId)).resolves.toEqual({ eligible: true });
    expect(drives).not.toHaveBeenCalled();
    expect((await rt.getWorkerResourceProvider(rt.getAccountScopedSettings(accountId))).constructor.name).toBe("FakeResourceProvider");
    await attachDrive(repo, "pan115");
    await expect(rt.queueCandidateTracking("tmdb_movie_1311031", undefined, accountId)).resolves.toMatchObject({ status: "queued" });
    vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "  ");
    await expect(rt.resolveDiscoveryEligibility(repo, accountId)).resolves.toMatchObject({ eligible: false, code: "no_connector_configured" });
  });

  it("recognizes seasons tracked across drives before checking discovery for a new run", async () => {
    vi.stubEnv("MEDIA_TRACK_EXA_MCP", "0");
    const primary = await attachDrive(repo, "pan115");
    const other = await attachDrive(repo, "quark");
    await rt.setAccountDriveOrder(accountId, [primary, other], repo);
    vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "fake");
    for (const season of [1, 2, 3, 4, 5]) {
      const queued = await rt.queueCandidateTracking(`tmdb_tv_1396_s${season}`, season < 3 ? primary : other, accountId);
      if (queued.status !== "queued" || !queued.workflowRunId) throw new Error(`Could not seed season ${season}: ${queued.status}`);
      const snapshot = (await repo.getWorkflowRunSnapshot(queued.workflowRunId, accountId))!;
      await repo.saveWorkflowRunSnapshot({ ...snapshot, workflowRun: { ...snapshot.workflowRun, status: "failed", finishedAt: now } });
    }
    vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "connector");
    const { queueRemainingSeasons } = await import("./library-catalog");
    const reserve = vi.spyOn(repo, "reserveWorkflowRun");
    await expect(queueRemainingSeasons(1396)).resolves.toMatchObject({ status: "already_tracked" });
    await expect(queueRemainingSeasons(1396, primary)).resolves.toMatchObject({ status: "unsupported", code: "no_connector_configured" });
    expect(reserve).not.toHaveBeenCalled();
  });

  it("supplies account TMDB metadata so the worker search adapter enriches IMDb identity", async () => {
    const drive = await attachDrive(repo, "quark");
    await repo.setAccountSetting(accountId, rt.TMDB_API_KEY_SETTING_KEY, "fixture-tmdb-token");
    const fetchTmdb = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ imdb_id: "tt1234567" }));
    const context = await rt.buildAccountContextResolver()(accountId, drive);
    expect(context.metadataProvider).toBeDefined();
    const search = vi.fn(async () => ({ id: "test", provider: "test", keyword: "Example", candidates: [], createdAt: now }));
    const adapter = new RealResourceProviderV2({
      provider: { search }, registry: new CandidateRegistry(), workflowRunId: "run",
      mediaContext: { tmdbId: 123, mediaType: "tv", season: 2 },
      ...(context.metadataProvider ? { metadataProvider: context.metadataProvider } : {}),
    });
    await adapter.search("Example");
    expect(fetchTmdb.mock.calls).toEqual([[expect.stringContaining("/3/tv/123/external_ids"), expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer fixture-tmdb-token" }) })]]);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ mediaContext: { tmdbId: 123, mediaType: "tv", season: 2, imdbId: "tt1234567" } }));
  });

  it("with public search off, refuses reservations and skips scheduled or urgent runs without a source", async () => {
    vi.stubEnv("MEDIA_TRACK_EXA_MCP", "0");
    const drive = await attachDrive(repo, "pan115");
    const work = await trackedMovie(repo, drive);
    await trackedMovie(repo, drive, accountId, 2); // ordinary patrol target, with no pending replacement
    const reserve = vi.spyOn(repo, "reserveWorkflowRun");
    const sourceFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
    const blocked = { status: "unsupported", code: "no_connector_configured", message: expect.stringContaining("设置 → 网盘与片源") };
    await expect(rt.queueCandidateTracking("tmdb_movie_1", drive, accountId)).resolves.toEqual(blocked);
    await expect(rt.queueCandidateTracking("tmdb_tv_1_s1", drive, accountId)).resolves.toEqual(blocked);
    await expect(rt.queueCandidateSeries("tmdb_tv_1_s1", drive, accountId)).resolves.toEqual(blocked);
    const { queueRemainingSeasons } = await import("./library-catalog");
    await expect(queueRemainingSeasons(1396, drive)).resolves.toEqual(blocked);
    const checkAcquisition = rt.buildReplacementDiscoveryGuard(repo);
    await expect(queueReplaceRequest({ repository: repo, work, checkAcquisition })).resolves.toEqual({ ...blocked, workflowRunId: null });
    await repo.createUserMessage({ ...work, body: "换源", episodeTags: ["MOVIE"], now });
    await repo.markUserMessagesUrgent({ ...work, now });
    await expect(enqueueUrgentReplaceRequests({ repository: repo, checkAcquisition })).resolves.toBe(0);
    await expect(repo.listWorksWithPendingMessages({ urgentOnly: true })).resolves.toEqual([]);
    await expect(repo.listUserMessages(work)).resolves.toMatchObject([{ status: "pending" }]);
    // Do not even resolve a half-configured model for an ineligible account.
    await repo.setAccountSetting(accountId, rt.LLM_BASE_URL_SETTING_KEY, "https://model.example");
    await expect(rt.runScheduledType3({ force: true })).resolves.toEqual({ outcomes: [] });
    expect(reserve).not.toHaveBeenCalled();
    expect(sourceFetch).not.toHaveBeenCalled();
  });

  it("can save a note without discovery and keeps an active replacement authoritative", async () => {
    vi.stubEnv("MEDIA_TRACK_EXA_MCP", "0");
    const drive = await attachDrive(repo, "pan115");
    const work = await trackedMovie(repo, drive);
    const target = { tmdbId: 1, mediaType: "movie" as const, storageId: drive };
    const { postUserMessageAction, processMessagesNowAction } = await import("../app/actions");
    await expect(processMessagesNowAction(target)).resolves.toEqual({ success: true, status: "nothing_waiting" });
    await expect(postUserMessageAction({ ...target, body: "换个版本", episodeTags: [] })).resolves.toEqual({ success: true });
    await expect(processMessagesNowAction(target)).resolves.toMatchObject({ success: false, code: "no_connector_configured" });
    const first = await queueReplaceRequest({ repository: repo, work });
    expect(first.status).toBe("queued");
    await expect(queueReplaceRequest({ repository: repo, work, checkAcquisition: rt.buildReplacementDiscoveryGuard(repo) }))
      .resolves.toEqual({ status: "already_running", workflowRunId: first.workflowRunId });
  });

  it("returns an HTTP 409 with the owner account's connector error, not the default account's config", async () => {
    vi.stubEnv("MEDIA_TRACK_EXA_MCP", "0");
    const owner = "acct_owner";
    const ownerDrive = await attachDrive(repo, "quark", owner);
    await attachDrive(repo, "pan115");
    await repo.setAccountSetting(accountId, "pansou_base_url", "https://legacy.example");
    const reserve = vi.spyOn(repo, "reserveWorkflowRun");
    const { POST } = await import("../app/api/agent/acquire/route");
    const response = await POST(new NextRequest("http://localhost/api/agent/acquire", {
      method: "POST", body: JSON.stringify({ tmdbId: 1, type: "movie", storageId: ownerDrive }),
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "no_connector_configured", message: expect.stringContaining("设置 → 网盘与片源") });
    expect(reserve).not.toHaveBeenCalled();
  });

  it("refuses connector actions in demo mode before probing", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    const { addConnectorAction, toggleConnectorAction, reprobeConnectorAction, removeConnectorAction,
      previewSourceAction, installSourceAction, verifyConnectorAction } = await import("../app/actions");
    await expect(previewSourceAction({ kind: "url", value: "https://no-request.example/index.json" })).rejects.toThrow();
    await expect(installSourceAction({ baseUrl: "https://no-request.example", definition: "{}", test: {} })).rejects.toThrow();
    await expect(verifyConnectorAction("source", 1, { keyword: "test" })).rejects.toThrow();
    await expect(addConnectorAction({ baseUrl: "https://no-request.example" })).rejects.toThrow();
    await expect(toggleConnectorAction({ connectorId: "test", enabled: true })).rejects.toThrow();
    await expect(reprobeConnectorAction("test")).rejects.toThrow();
    await expect(removeConnectorAction("test")).rejects.toThrow();
    expect(await listConnectorsForUi(repo, accountId)).toEqual([]);
  });

  it("searches a real local media/subtitle connector with the matching channels, stores health, and accepts stateless subtitle tickets only at that revision", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "mediary-discovery-"));
    vi.stubEnv("MEDIA_TRACK_DATA_DIR", dataDir);
    const requests: Array<{ path?: string; auth?: string; body?: unknown }> = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      requests.push({ ...(req.url ? { path: req.url } : {}), ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), ...(payload ? { body: payload } : {}) });
      res.setHeader("content-type", "application/json");
      if (req.url === "/manifest.json") res.end(JSON.stringify(manifest));
      else if (req.url === "/search") res.end(JSON.stringify({ status: "degraded", reason: "timeout", results: [{ kind: "magnet", title: "Test", infoHash: "a".repeat(40) }] }));
      else if (req.url === "/subtitles/search") res.end(JSON.stringify({ status: "ok", results: [{ ref: "zh_sub", title: "Subtitle", lang: "zh" }] }));
      else if (req.url === "/subtitles/fetch") res.end(JSON.stringify({ filename: "film.S02E04.srt", text: "1\n00:00:01,000 --> 00:00:03,000\n字幕\n" }));
      else { res.statusCode = 404; res.end(); }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { addConnectorAction, toggleConnectorAction, removeConnectorAction } = await import("../app/actions");
      const connected = await addConnectorAction({ baseUrl, bearerToken: "local-key" });
      if (!connected.ok) throw new Error(connected.message);
      const scoped = rt.getAccountScopedSettings(accountId);
      const provider = await rt.getWorkerResourceProvider(scoped, "pan115");
      const mediaContext = { tmdbId: 123, mediaType: "tv" as const, season: 2 };
      await expect(provider.search({ keyword: "Test", mediaContext })).resolves.toMatchObject({
        candidates: [{ type: "magnet", title: "Test" }],
        sourceHealth: { status: "degraded" },
      });
      expect((await listConnectorsForUi(repo, accountId))[0]).toMatchObject({ lastHealth: { status: "degraded", message: "timeout" }, rev: 1 });
      const config = await rt.getAccountSubtitleConfig(scoped, repo);
      expect(config.connectors).toMatchObject([{ connectorId: connected.item.id, configRev: 1, accountId, expectedOrigin: baseUrl }]);
      const { GET, POST } = await import("../app/api/subtitles/assrt/route");
      const path = "http://localhost/api/subtitles/assrt";
      const search = await GET(new NextRequest(`${path}?q=Test&tmdbId=123&mediaType=tv&seasonNumber=2&episodeNumber=4`));
      const { candidates: [subtitle] } = await search.json();
      expect(subtitle).toMatchObject({ source: "connector", externalId: expect.any(String) });
      const importSubtitle = (externalId: string | undefined) => POST(new NextRequest(path, {
        method: "POST", headers: { origin: "http://localhost", host: "localhost" },
        body: JSON.stringify({ tmdbId: 123, mediaType: "tv", seasonNumber: 2, episodeCode: "S02E04", candidateId: subtitle.id, source: subtitle.source, externalId }),
      }));
      expect((await importSubtitle(undefined)).status).toBe(400);
      const imported = await importSubtitle(subtitle.externalId);
      expect(imported.status).toBe(200);
      expect(await imported.json()).toMatchObject({ ok: true, landedCount: 1, subtitles: [{ source: "connector" }] });
      const rows = await repo.listLocalSubtitles!({ accountId, tmdbId: 123, mediaType: "tv" });
      expect(rows).toMatchObject([{ source: "connector", sourceRef: `connector:${subtitle.id}` }]);
      expect(JSON.stringify(rows)).not.toContain(subtitle.externalId);
      const wrongNamespace = await POST(new NextRequest(path, {
        method: "POST", headers: { origin: "http://localhost", host: "localhost" },
        body: JSON.stringify({ tmdbId: 123, mediaType: "tv", candidateId: 5, source: "subdl", externalId: "a" }),
      }));
      expect(wrongNamespace.status).toBe(400);
      expect(await toggleConnectorAction({ connectorId: connected.item.id, enabled: false })).toMatchObject({ ok: true });
      expect(createSubtitleProviderFromConfig(await rt.getAccountSubtitleConfig(scoped, repo))).toBeNull();
      expect(await toggleConnectorAction({ connectorId: connected.item.id, enabled: true })).toMatchObject({ ok: true });
      expect((await importSubtitle(subtitle.externalId)).status).toBe(422);
      expect(requests).toEqual([
        { path: "/manifest.json", auth: "Bearer local-key" },
        { path: "/search", auth: "Bearer local-key", body: { keyword: "Test", mediaContext, channels: ["115", "magnet"] } },
        { path: "/subtitles/search", auth: "Bearer local-key", body: { keyword: "Test", mediaContext, episode: 4 } },
        { path: "/subtitles/fetch", auth: "Bearer local-key", body: { ref: "zh_sub" } },
      ]);
      const { readAgentConfig } = await import("./agent-api/config-io");
      const configView = await readAgentConfig(accountId);
      expect(configView.connectors).toMatchObject([{ id: connected.item.id, hasToken: true, manifest }]);
      expect(JSON.stringify(configView)).not.toContain("local-key");
      expect(await removeConnectorAction(connected.item.id)).toEqual({ ok: true });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
