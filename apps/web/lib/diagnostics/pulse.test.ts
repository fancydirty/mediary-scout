import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  LAN_AUTH_SETTING_KEY,
  setVirtualEmbyEnabled,
} from "@media-track/workflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTOR_REGISTRY_KEY,
  mapConnectorFaultToDiagnosticCode,
  recordConnectorSearchHealth,
} from "../connector-registry";
import { connectorFixture } from "../connector-test-fixtures";
import { recordObservation } from "../discovery-sources";
import {
  __resetPulseStateForTests,
  buildPulsePayload,
  buildPulsePreview,
  disableTelemetryOptIn,
  enableTelemetryOptIn,
  getTelemetrySettingsView,
  getTodayDiagnosticErrors,
  isTelemetryEnvDisabled,
  PULSE_ERROR_BACKOFF_MS,
  PULSE_MIN_FLUSH_INTERVAL_MS,
  recordDiagnosticError,
  runPulseFlushIfDue,
} from "./pulse";
import {
  PULSE_ENDPOINT_URL,
  PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID,
  SUPPORT_BUNDLE_WORKFLOW_SAMPLE_LIMIT,
  TELEMETRY_BACKOFF_UNTIL_SETTING_KEY,
  TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY,
  TELEMETRY_INSTALL_ID_SETTING_KEY,
  TELEMETRY_LAST_SENT_AT_SETTING_KEY,
  TELEMETRY_LAST_SENT_DAY_SETTING_KEY,
  TELEMETRY_LAST_SENT_HASH_SETTING_KEY,
  TELEMETRY_OPT_IN_SETTING_KEY,
  UUID_V4_RE,
  validatePulsePayload,
} from "./pulse-schema";
import { buildSanitizedSupportBundle } from "./support-bundle";

describe("Opt-in Anonymous Diagnostics (pulse.ts) & Sanitized Support Bundle", () => {
  beforeEach(() => {
    __resetPulseStateForTests();
  });

  afterEach(() => {
    __resetPulseStateForTests();
    vi.restoreAllMocks();
  });

  it("is strictly Default-OFF: 0 outbound fetches, 0 persisted install_id, and 0 memory error allocations", async () => {
    const repo = new InMemoryWorkflowRepository();
    const fetchSpy = vi.fn<typeof fetch>();
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test" };

    const view = await getTelemetrySettingsView(repo, env);
    expect(view).toEqual({ optIn: false, envDisabled: false });

    // Error hook while opted-out is a pure O(1) no-op
    recordDiagnosticError("drive_auth", "storage_frozen", new Date("2027-01-02T10:00:00Z"), env);
    expect(getTodayDiagnosticErrors(new Date("2027-01-02T10:00:00Z"), env)).toEqual([]);

    const outcome = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: fetchSpy,
      now: new Date("2027-01-02T10:00:00Z"),
    });
    expect(outcome).toEqual({ status: "opted_out" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY)).toBeNull();
  });

  it("previewing while opted-out uses placeholder UUID and NEVER generates or persists install_id", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };

    const preview = await buildPulsePreview({
      repo,
      env,
      now: new Date("2027-01-02T10:00:00Z"),
    });
    expect(preview.endpoint).toBe(PULSE_ENDPOINT_URL);
    expect(preview.optIn).toBe(false);
    expect(preview.persistedInstallId).toBe(false);
    expect(preview.payload.installId).toBe(PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID);
    expect(
      validatePulsePayload(preview.payload, {
        allowPreviewPlaceholder: true,
        referenceNow: new Date("2027-01-02T10:00:00Z"),
      }).ok,
    ).toBe(true);

    // Crucial: DB still has zero install_id
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY)).toBeNull();
  });

  it("enabling opt-in creates RFC 9562 UUIDv4, records error counts, and disabling immediately deletes install_id + throttle keys + memory errors", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "2026.1228.0",
      MEDIA_TRACK_DESKTOP: "1",
    };

    const enabled = await enableTelemetryOptIn(repo, env);
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) throw new Error("expected ok");
    expect(enabled.installId).toMatch(UUID_V4_RE);
    expect(enabled.installId).not.toBe(PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID);
    expect(await repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY)).toBe("1");
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBe(enabled.installId);

    const now = new Date("2027-01-02T09:00:00Z");
    recordDiagnosticError("llm_agent", "rate_limited", now, env);
    recordDiagnosticError("llm_agent", "rate_limited", now, env);
    recordDiagnosticError("drive_auth", "storage_frozen", now, env);
    expect(getTodayDiagnosticErrors(now, env)).toEqual([
      { subsystem: "drive_auth", code: "storage_frozen", count: 1 },
      { subsystem: "llm_agent", code: "rate_limited", count: 2 },
    ]);

    const fetchSpy = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 202 }),
    );
    const flush = await runPulseFlushIfDue({ repo, env, fetchImpl: fetchSpy, now });
    expect(flush.status).toBe("sent");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await repo.getSetting(TELEMETRY_LAST_SENT_DAY_SETTING_KEY)).toBe("2027-01-02");

    // Disable -> immediately purges install_id, throttle keys, and in-memory errors
    const disabled = await disableTelemetryOptIn(repo);
    expect(disabled).toMatchObject({ ok: true, enabled: false });
    expect(await repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY)).toBe("0");
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_LAST_SENT_DAY_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_LAST_SENT_HASH_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_LAST_SENT_AT_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY)).toBeNull();
    expect(getTodayDiagnosticErrors(now, env)).toEqual([]);

    // Re-enabling later generates a brand-new unlinked UUIDv4
    const reEnabled = await enableTelemetryOptIn(repo, env);
    expect(reEnabled.ok).toBe(true);
    if (reEnabled.ok) {
      expect(reEnabled.installId).not.toBe(enabled.installId);
    }
  });

  it("enforces MEDIARY_TELEMETRY_DISABLED=1 and isDemoMode() hard lockouts while ignoring DO_NOT_TRACK=1", async () => {
    const repo = new InMemoryWorkflowRepository();

    // Generic DO_NOT_TRACK=1 must NOT disable Mediary telemetry
    expect(isTelemetryEnvDisabled({ DO_NOT_TRACK: "1" })).toBe(false);
    expect(isTelemetryEnvDisabled({ MEDIARY_TELEMETRY_DISABLED: "1" })).toBe(true);
    expect(isTelemetryEnvDisabled({ MEDIARY_TELEMETRY_DISABLED: " true " })).toBe(true);

    const lockedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIARY_TELEMETRY_DISABLED: "1",
    };
    const attempt = await enableTelemetryOptIn(repo, lockedEnv);
    expect(attempt.ok).toBe(false);
    expect(attempt.message).toContain("MEDIARY_TELEMETRY_DISABLED");

    // Even if DB previously had opt-in = 1 and an install_id, background flush refuses to send and purges leftover install_id
    await repo.setSetting(TELEMETRY_OPT_IN_SETTING_KEY, "1");
    await repo.setSetting(
      TELEMETRY_INSTALL_ID_SETTING_KEY,
      "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    );
    const fetchSpy = vi.fn<typeof fetch>();
    const outcome = await runPulseFlushIfDue({
      repo,
      env: lockedEnv,
      fetchImpl: fetchSpy,
      now: new Date("2027-01-02T10:00:00Z"),
    });
    expect(outcome).toEqual({ status: "disabled_by_env" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBeNull();

    // Demo mode is also locked out
    const demoOutcome = await runPulseFlushIfDue({
      repo,
      env: { NODE_ENV: "test", MEDIA_TRACK_DEMO_MODE: "1" },
      fetchImpl: fetchSpy,
      now: new Date("2027-01-02T10:00:00Z"),
    });
    expect(demoOutcome).toEqual({ status: "skipped_demo" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("excludes factory free-preset LLM, collects pikpak + legacy PAN115_COOKIE drives, and reads remoteAccessMode without side effects", async () => {
    const repo = new InMemoryWorkflowRepository();
    const tmpDataDir = mkdtempSync(path.join(tmpdir(), "pulse-test-"));
    try {
      mkdirSync(path.join(tmpDataDir, "tailnet"), { recursive: true });
      writeFileSync(
        path.join(tmpDataDir, "tailnet", "access.json"),
        JSON.stringify({ enabled: true, https: true }),
      );

      const env: NodeJS.ProcessEnv = {
        NODE_ENV: "test",
        MEDIA_TRACK_APP_VERSION: "v2027.01.02",
        MEDIA_TRACK_DATA_DIR: tmpDataDir,
        MEDIA_TRACK_EXA_MCP: "1", // Exa MCP default ON must NOT count as hasSearchConnector!
        PAN115_COOKIE: "UID=legacy115cookie; CID=secret;",
      };

      // Seed pikpak & quark drives
      await repo.upsertConnectedStorage({
        id: "cs_pikpak",
        accountId: DEFAULT_ACCOUNT_ID,
        provider: "pikpak",
        providerUid: "pikpak-user-999",
        payload: { accessToken: "secret-pikpak-tok" },
        createdAt: "2027-01-01T00:00:00Z",
      });
      await repo.upsertConnectedStorage({
        id: "cs_quark",
        accountId: DEFAULT_ACCOUNT_ID,
        provider: "quark",
        providerUid: "quark-user-888",
        payload: { cookie: "secret-quark-cookie" },
        createdAt: "2027-01-01T00:00:00Z",
      });

      const emptySnapshot = await buildPulsePayload({
        repo,
        env,
        now: new Date("2027-01-02T10:00:00Z"),
        preview: true,
      });
      expect(emptySnapshot.funnel.driveProviders).toEqual(["pan115", "pikpak", "quark"]);
      expect(emptySnapshot.funnel.hasLlmConfigured).toBe(false); // free-preset excluded!
      expect(emptySnapshot.funnel.hasSearchConnector).toBe(false); // Exa MCP excluded!
      expect(emptySnapshot.funnel.remoteAccessMode).toBe("tailscale");

      // Now configure a user-owned LLM + Prowlarr + Assrt + Virtual Emby + LAN Auth
      await repo.setAccountSetting(
        DEFAULT_ACCOUNT_ID,
        "llm_base_url",
        "https://api.deepseek.com/v1",
      );
      await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "llm_model_id", "deepseek-chat");
      await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "llm_api_key", "sk-secret-deepseek-key");
      await repo.setAccountSetting(
        DEFAULT_ACCOUNT_ID,
        "prowlarr_base_url",
        "http://192.168.1.20:9696",
      );
      await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "prowlarr_api_key", "prowlarr-secret-key");
      await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "assrt_token", "assrt-secret-token");
      await setVirtualEmbyEnabled(repo, true);
      await repo.setSetting(LAN_AUTH_SETTING_KEY, "1");
      await repo.createAccount({
        id: DEFAULT_ACCOUNT_ID,
        username: "owner",
        passwordHash: "scrypt$hashed",
        isOwner: true,
        createdAt: "2027-01-01T00:00:00Z",
        groupId: null,
      });

      const configuredSnapshot = await buildPulsePayload({
        repo,
        env,
        now: new Date("2027-01-02T10:00:00Z"),
        preview: true,
      });
      expect(configuredSnapshot.funnel.hasLlmConfigured).toBe(true);
      expect(configuredSnapshot.funnel.hasSearchConnector).toBe(true);
      expect(configuredSnapshot.funnel.hasSubtitleKey).toBe(true);
      expect(configuredSnapshot.funnel.virtualEmbyEnabled).toBe(true);
      expect(configuredSnapshot.funnel.lanAuthEnabled).toBe(true);
    } finally {
      rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });

  it("enforces client billing circuit breakers: 6h min interval, max 3 flushes/UTC day, unchanged hash skip, and 24h error backoff", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };
    await enableTelemetryOptIn(repo, env);

    const fetchSpy = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 202 }),
    );

    // Flush #1 at 00:00 UTC -> sent
    const t0 = Date.parse("2027-01-02T00:00:00Z");
    expect(
      (await runPulseFlushIfDue({ repo, env, fetchImpl: fetchSpy, now: new Date(t0) })).status,
    ).toBe("sent");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 2 hours later (even if state changed & in-memory cache reset like a container restart) -> throttled by persisted 6h interval!
    __resetPulseStateForTests();
    await setVirtualEmbyEnabled(repo, true);
    expect(
      (
        await runPulseFlushIfDue({
          repo,
          env,
          fetchImpl: fetchSpy,
          now: new Date(t0 + 2 * 3600_000),
        })
      ).status,
    ).toBe("throttled_interval");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // At +6h with unchanged snapshot -> restore original state first to test unchanged hash skip
    await setVirtualEmbyEnabled(repo, false);
    expect(
      (
        await runPulseFlushIfDue({
          repo,
          env,
          fetchImpl: fetchSpy,
          now: new Date(t0 + PULSE_MIN_FLUSH_INTERVAL_MS),
        })
      ).status,
    ).toBe("unchanged_today");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // At +6h15m after enabling Virtual Emby -> Flush #2 sent
    await setVirtualEmbyEnabled(repo, true);
    __resetPulseStateForTests();
    const t2 = t0 + PULSE_MIN_FLUSH_INTERVAL_MS + 15 * 60_000;
    expect(
      (await runPulseFlushIfDue({ repo, env, fetchImpl: fetchSpy, now: new Date(t2) })).status,
    ).toBe("sent");
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // At +13h after adding a drive -> Flush #3 sent
    await repo.upsertConnectedStorage({
      id: "cs_pikpak",
      accountId: DEFAULT_ACCOUNT_ID,
      provider: "pikpak",
      providerUid: "uid1",
      payload: {},
      createdAt: "2027-01-02T12:00:00Z",
    });
    const t3 = t2 + PULSE_MIN_FLUSH_INTERVAL_MS + 15 * 60_000;
    expect(
      (await runPulseFlushIfDue({ repo, env, fetchImpl: fetchSpy, now: new Date(t3) })).status,
    ).toBe("sent");
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    // At +20h (same UTC day 2027-01-02) after another state change -> capped at 3 flushes/UTC day!
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "assrt_token", "tok");
    __resetPulseStateForTests();
    const t4 = t3 + PULSE_MIN_FLUSH_INTERVAL_MS + 15 * 60_000;
    expect(new Date(t4).toISOString().slice(0, 10)).toBe("2027-01-02");
    expect(
      (await runPulseFlushIfDue({ repo, env, fetchImpl: fetchSpy, now: new Date(t4) })).status,
    ).toBe("throttled_daily_cap");
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    // Next UTC day (2027-01-03T08:00:00Z): simulate HTTP 500 -> backs off for full 24 hours (no tight-loop retry!)
    __resetPulseStateForTests();
    fetchSpy.mockResolvedValueOnce(new Response("error", { status: 500 }));
    const errDayMs = Date.parse("2027-01-03T08:00:00Z");
    const errOutcome = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: fetchSpy,
      now: new Date(errDayMs),
    });
    expect(errOutcome).toEqual({ status: "backed_off_24h" });
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    // 12 hours later -> still backed off, 0 network calls!
    const duringBackoff = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: fetchSpy,
      now: new Date(errDayMs + 12 * 3600_000),
    });
    expect(duringBackoff).toEqual({ status: "skipped_not_due" });
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    // 24 hours + 1s later -> allowed to try again
    const afterBackoff = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: fetchSpy,
      now: new Date(errDayMs + PULSE_ERROR_BACKOFF_MS + 1000),
    });
    expect(afterBackoff.status).toBe("sent");
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it("buildSanitizedSupportBundle leaks ZERO sensitive UIDs, cookies, tokens, URLs, movie titles, or install_id", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
      MEDIA_TRACK_POSTGRES_URL: "postgresql://secret_user:SuperSecretPgPass@db.internal:5432/mediary",
    };

    const enabled = await enableTelemetryOptIn(repo, env);
    if (!enabled.ok) throw new Error("expected opt-in");

    const secrets = {
      installId: enabled.installId,
      pgPass: "SuperSecretPgPass",
      driveUid: "UID_9988776655",
      driveLabel: "老王私人网盘账号",
      driveCookie: "CID=TOP_SECRET_115_COOKIE_VALUE",
      frozenText: "Cookie expired for account 13800138000 at /volume1/video",
      rootCid: "cid_secret_folder_888",
      connectorUrl: "https://private-pansou.myhome.internal:8443",
      connectorToken: "BearerSecretConnectorKey999",
      llmUrl: "https://my-private-llm.gateway.internal/v1",
      llmKey: "sk-live-UltraSecretOpenAiKey12345",
      llmModel: "my-private-finetuned-model-v9",
      prowlarrUrl: "http://10.0.0.55:9696/prowlarr",
      prowlarrKey: "ProwlarrApiSecret7777",
      assrtToken: "AssrtPrivateToken6666",
      subdlKey: "SubdlPrivateKey5555",
      showTitle: "绝密私人家庭录像合集",
    };

    await repo.upsertConnectedStorage({
      id: "cs_secret_115",
      accountId: DEFAULT_ACCOUNT_ID,
      provider: "pan115",
      providerUid: secrets.driveUid,
      label: secrets.driveLabel,
      payload: { cookie: secrets.driveCookie },
      rootCid: secrets.rootCid,
      moviesCid: "m_cid",
      tvCid: "tv_cid",
      animeCid: "an_cid",
      createdAt: "2027-01-01T00:00:00Z",
    });
    await repo.setConnectedStorageStatus(
      "cs_secret_115",
      "frozen",
      secrets.frozenText,
      "2027-01-02T01:00:00Z",
    );
    await repo.upsertDriveSpaceCache?.({
      storageId: "cs_secret_115",
      totalBytes: 1000,
      usedBytes: 900,
      probedAt: "2027-01-02T01:00:00Z",
    });

    const connector = {
      ...connectorFixture({
        status: "fault",
        message: `Connector auth error at ${secrets.connectorUrl}`,
      }),
      baseUrl: secrets.connectorUrl,
      origin: secrets.connectorUrl,
      hasToken: true,
    };
    await repo.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      CONNECTOR_REGISTRY_KEY,
      JSON.stringify({ v: 1, rev: 1, items: [connector] }),
    );
    await repo.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      `discovery:v1:secret:${connector.id}`,
      JSON.stringify({ v: 1, origin: secrets.connectorUrl, token: secrets.connectorToken }),
    );

    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "llm_base_url", secrets.llmUrl);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "llm_api_key", secrets.llmKey);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "llm_model_id", secrets.llmModel);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "prowlarr_base_url", secrets.prowlarrUrl);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "prowlarr_api_key", secrets.prowlarrKey);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "assrt_token", secrets.assrtToken);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "subdl_api_key", secrets.subdlKey);

    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_secret_115",
      title: {
        id: "title_secret_1",
        tmdbId: 99999,
        type: "tv",
        title: secrets.showTitle,
        originalTitle: secrets.showTitle,
        year: 2026,
        aliases: [secrets.showTitle],
      },
      season: {
        id: "season_secret_1",
        mediaTitleId: "title_secret_1",
        seasonNumber: 1,
        status: "active",
        qualityPreference: "1080p",
        storageDirectoryId: secrets.rootCid,
        totalEpisodes: 12,
        latestAiredEpisode: 4,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "run_secret_1",
        trackedSeasonId: "season_secret_1",
        kind: "type2_init",
        status: "failed",
        startedAt: "2027-01-02T02:00:00Z",
        finishedAt: "2027-01-02T02:05:00Z",
        auditEvents: [],
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    recordDiagnosticError("drive_auth", "storage_frozen", new Date("2027-01-02T03:00:00Z"), env);

    const bundle = await buildSanitizedSupportBundle({
      repo,
      accountId: DEFAULT_ACCOUNT_ID,
      env,
      now: new Date("2027-01-02T04:00:00Z"),
      probeUpdater: false,
    });

    const serialized = JSON.stringify(bundle);
    for (const [key, secretValue] of Object.entries(secrets)) {
      expect(serialized, `Support bundle leaked ${key}`).not.toContain(secretValue);
    }
    expect(serialized).not.toContain(connector.id);

    expect(bundle.telemetry).toEqual({ optIn: true, envDisabled: false });
    expect(bundle.system.dbEngine).toBe("postgres");
    expect(bundle.drives).toEqual([
      {
        provider: "pan115",
        source: "connected_storage",
        status: "frozen",
        frozenReasonCode: "auth_expired",
        provisioned: true,
        spaceBucket: "tight_85pct",
      },
    ]);
    expect(bundle.services.llm).toEqual({
      configured: true,
      usingFreePreset: false,
      source: "db",
      hasConfigError: false,
    });
    expect(bundle.services.prowlarr).toEqual({
      status: "configured",
      fromEnv: false,
    });
    expect(bundle.services.subtitles).toEqual({
      assrtConfigured: true,
      subdlConfigured: true,
    });
    expect(bundle.workflowsLast7d.sampleLimit).toBe(SUPPORT_BUNDLE_WORKFLOW_SAMPLE_LIMIT);
    expect(bundle.workflowsLast7d.truncated).toBe(false);
    expect(bundle.workflowsLast7d.countsByKindAndStatus).toEqual([
      { kind: "type2_init", status: "failed", count: 1 },
    ]);
    expect(bundle.workflowsLast7d.todayDiagnosticErrors).toEqual([
      { subsystem: "drive_auth", code: "storage_frozen", count: 1 },
    ]);
  });

  it("maps structured and free-text search connector faults to precise PulseErrorCode values", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test" };
    await enableTelemetryOptIn(repo, env);

    expect(
      mapConnectorFaultToDiagnosticCode("访问密钥缺失或与当前地址不匹配，请重新填写密钥。"),
    ).toBe("config_invalid");
    expect(mapConnectorFaultToDiagnosticCode("invalid_url")).toBe("config_invalid");
    expect(mapConnectorFaultToDiagnosticCode("CONNECTOR_INVALID_URL")).toBe("config_invalid");
    expect(mapConnectorFaultToDiagnosticCode("timeout")).toBe("timeout");
    expect(mapConnectorFaultToDiagnosticCode("CONNECTOR_TIMEOUT")).toBe("timeout");
    expect(mapConnectorFaultToDiagnosticCode("rate_limited")).toBe("rate_limited");
    expect(mapConnectorFaultToDiagnosticCode("CONNECTOR_RATE_LIMITED")).toBe("rate_limited");
    expect(mapConnectorFaultToDiagnosticCode("auth")).toBe("auth_expired");
    expect(mapConnectorFaultToDiagnosticCode("unauthorized")).toBe("auth_expired");
    expect(mapConnectorFaultToDiagnosticCode("CONNECTOR_AUTH")).toBe("auth_expired");
    expect(mapConnectorFaultToDiagnosticCode("unreachable")).toBe("network_unreachable");
    expect(mapConnectorFaultToDiagnosticCode("CONNECTOR_UNREACHABLE")).toBe("network_unreachable");
    expect(mapConnectorFaultToDiagnosticCode("bad_response")).toBe("invalid_response");
    expect(mapConnectorFaultToDiagnosticCode("protocol_error")).toBe("invalid_response");
    expect(mapConnectorFaultToDiagnosticCode("CONNECTOR_BAD_HITS")).toBe("invalid_response");
    expect(mapConnectorFaultToDiagnosticCode("upstream")).toBe("upstream_5xx");
    expect(mapConnectorFaultToDiagnosticCode("HTTP 402 insufficient balance")).toBe(
      "quota_exceeded",
    );

    const item = connectorFixture({ enabled: true });
    await repo.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      CONNECTOR_REGISTRY_KEY,
      JSON.stringify({ v: 1, rev: 1, items: [item] }),
    );
    await recordObservation(
      { repo, accountId: DEFAULT_ACCOUNT_ID },
      item,
      "lastHealth",
      {
        sourceId: item.id,
        status: "failed",
        count: 0,
        reason: "timeout",
      },
    );
    await recordConnectorSearchHealth(
      repo,
      DEFAULT_ACCOUNT_ID,
      item.id,
      item.rev,
      "fault",
      "访问密钥缺失或与当前地址不匹配，请重新填写密钥。",
      "lastProbe",
    );
    // Subtitle search & subtitle download connector faults must record under "subtitle", NOT "search_connector"
    await recordObservation(
      { repo, accountId: DEFAULT_ACCOUNT_ID },
      item,
      "lastSubtitleSearch",
      {
        sourceId: item.id,
        status: "failed",
        count: 0,
        reason: "rate_limited",
      },
    );
    await recordObservation(
      { repo, accountId: DEFAULT_ACCOUNT_ID },
      item,
      "lastSubtitleFetch",
      {
        sourceId: item.id,
        status: "failed",
        count: 0,
        reason: "bad_response",
      },
    );

    expect(getTodayDiagnosticErrors(new Date(), env)).toEqual([
      { subsystem: "search_connector", code: "config_invalid", count: 1 },
      { subsystem: "search_connector", code: "timeout", count: 1 },
      { subsystem: "subtitle", code: "invalid_response", count: 1 },
      { subsystem: "subtitle", code: "rate_limited", count: 1 },
    ]);
  });

  it("never recreates telemetry_install_id when opt-out races with an in-flight background flush", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };

    // Case 1: telemetry_opt_in transiently read as "1", but concurrent disableTelemetryOptIn already deleted install_id
    await enableTelemetryOptIn(repo, env);
    let interceptedOptInReads = 0;
    const origGetSetting = repo.getSetting.bind(repo);
    vi.spyOn(repo, "getSetting").mockImplementation(async (key: string) => {
      if (key === TELEMETRY_OPT_IN_SETTING_KEY && interceptedOptInReads === 0) {
        interceptedOptInReads += 1;
        // Simulate user clicking OFF right after runPulseFlushIfDue checked telemetry_opt_in === "1"
        await disableTelemetryOptIn(repo);
        return "1";
      }
      return origGetSetting(key);
    });

    const fetchSpy = vi.fn<typeof fetch>();
    const race1 = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: fetchSpy,
      now: new Date("2027-01-02T10:00:00Z"),
    });
    expect(race1).toEqual({ status: "aborted_opted_out" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await origGetSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBeNull();
    expect(await origGetSetting(TELEMETRY_OPT_IN_SETTING_KEY)).toBe("0");

    vi.restoreAllMocks();
    __resetPulseStateForTests();

    // Case 2: user toggles OFF while outbound HTTP POST is in flight
    await enableTelemetryOptIn(repo, env);
    const midFlightFetch = vi.fn<typeof fetch>(async () => {
      await disableTelemetryOptIn(repo);
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    });
    const race2 = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: midFlightFetch,
      now: new Date("2027-01-02T11:00:00Z"),
    });
    expect(race2).toEqual({ status: "aborted_opted_out" });
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_LAST_SENT_DAY_SETTING_KEY)).toBeNull();
  });

  it("excludes subtitle-only connectors (media: []) from hasSearchConnector while counting them in hasSubtitleKey", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };

    const subtitleOnly = {
      ...connectorFixture({ enabled: true }),
      id: "c1111111-1111-4111-8111-111111111111",
      hasToken: false,
      manifest: {
        protocol: "mediary-connector" as const,
        protocolVersion: 1 as const,
        name: "纯字幕连接器",
        version: "1.0.0",
        capabilities: { media: [], subtitles: "text-v1" as const },
      },
    };
    await repo.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      CONNECTOR_REGISTRY_KEY,
      JSON.stringify({ v: 1, rev: 1, items: [subtitleOnly] }),
    );

    const subOnlyPayload = await buildPulsePayload({
      repo,
      env,
      now: new Date("2027-01-02T10:00:00Z"),
      preview: true,
    });
    expect(subOnlyPayload.funnel.hasSubtitleKey).toBe(true);
    expect(subOnlyPayload.funnel.hasSearchConnector).toBe(false);

    // Adding a media-capable connector flips hasSearchConnector to true
    const mediaCapable = {
      ...connectorFixture({ enabled: true }),
      id: "c2222222-2222-4222-8222-222222222222",
      hasToken: false,
    };
    await repo.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      CONNECTOR_REGISTRY_KEY,
      JSON.stringify({ v: 1, rev: 2, items: [subtitleOnly, mediaCapable] }),
    );

    const bothPayload = await buildPulsePayload({
      repo,
      env,
      now: new Date("2027-01-02T10:00:00Z"),
      preview: true,
    });
    expect(bothPayload.funnel.hasSubtitleKey).toBe(true);
    expect(bothPayload.funnel.hasSearchConnector).toBe(true);
  });

  it("playbackSucceeded24h excludes manual mark-unwatched and manual bulk mark-watched without real duration/position", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };
    const now = new Date("2027-01-02T12:00:00Z");

    // 1) Manual batch mark-watched on an unplayed show (positionTicks: 0, durationTicks: 0, played: true)
    await repo.markTitlePlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      mediaType: "tv",
      tmdbId: 1001,
      played: true,
      targets: [{ seasonNumber: 1, episodeNumber: 1 }],
      now: "2027-01-02T11:30:00Z",
    });
    let payload = await buildPulsePayload({ repo, env, now, preview: true });
    expect(payload.funnel.playbackSucceeded24h).toBe(false);

    // 2) Previously played 10 days ago (has durationTicks > 0), then manually marked unwatched today
    await repo.upsertPlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 1002,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
      positionTicks: 12_000_000_000,
      durationTicks: 72_000_000_000,
      played: false,
      playCount: 0,
      lastPlayedAt: "2026-12-20T10:00:00Z",
    });
    await repo.markTitlePlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      mediaType: "movie",
      tmdbId: 1002,
      played: false,
      now: "2027-01-02T11:45:00Z",
    });
    payload = await buildPulsePayload({ repo, env, now, preview: true });
    expect(payload.funnel.playbackSucceeded24h).toBe(false);

    // 3) Real mid-stream playback in last 24h (positionTicks > 0) -> true
    await repo.upsertPlaybackProgress({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 1003,
      mediaType: "tv",
      seasonNumber: 1,
      episodeNumber: 2,
      positionTicks: 3_000_000_000,
      durationTicks: 24_000_000_000,
      played: false,
      playCount: 0,
      lastPlayedAt: "2027-01-02T11:50:00Z",
    });
    payload = await buildPulsePayload({ repo, env, now, preview: true });
    expect(payload.funnel.playbackSucceeded24h).toBe(true);
  });

  it("acquisitionSucceeded24h ignores 0-new-episode type3_monitor patrols and survives >50 active queued tasks", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };
    const now = new Date("2027-01-02T12:00:00Z");

    // Seed an already-populated season acquired 10 days ago, plus an empty type3_monitor patrol today (0 new episodes)
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_1",
      title: {
        id: "title_old_show",
        tmdbId: 2001,
        type: "tv",
        title: "老剧集",
        originalTitle: "Old Show",
        year: 2026,
        aliases: [],
      },
      season: {
        id: "season_old_1",
        mediaTitleId: "title_old_show",
        seasonNumber: 1,
        status: "active",
        qualityPreference: "1080p",
        storageDirectoryId: "dir_1",
        totalEpisodes: 12,
        latestAiredEpisode: 4,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "run_patrol_empty",
        trackedSeasonId: "season_old_1",
        kind: "type3_monitor",
        status: "succeeded",
        startedAt: "2027-01-02T04:00:00Z",
        finishedAt: "2027-01-02T04:01:00Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "season_old_1",
          episodeCode: "S01E01",
          airDate: "2026-12-01",
          title: "第 1 集",
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileIds: ["f_old_1"],
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [
        {
          id: "notif_already_current",
          workflowRunId: "run_patrol_empty",
          kind: "already_current",
          title: "巡检完成",
          body: "无新增集数",
          createdAt: "2027-01-02T04:01:00Z",
        },
      ],
    });
    await repo.insertEpisodeCopiesIfAbsent([
      {
        trackedSeasonId: "season_old_1",
        episodeCode: "S01E01",
        storageId: "cs_1",
        fileIds: ["f_old_1"],
        sizeBytes: 1_000_000_000,
        quality: "1080p",
        runId: "run_init_old",
        recordedAt: "2026-12-20T00:00:00Z",
        fileStatus: "present",
        verifiedAt: "2026-12-20T00:00:00Z",
      },
    ]);

    const afterEmptyPatrol = await buildPulsePayload({ repo, env, now, preview: true });
    expect(afterEmptyPatrol.funnel.libraryTitlesBucket).toBe("1-5");
    expect(afterEmptyPatrol.funnel.acquisitionSucceeded24h).toBe(false);

    // Now seed 55 active (`queued` / `running`) tasks ahead in the queue + 1 newly succeeded acquisition today
    for (let i = 1; i <= 55; i += 1) {
      await repo.saveWorkflowRunSnapshot({
        accountId: DEFAULT_ACCOUNT_ID,
        connectedStorageId: "cs_1",
        title: {
          id: `title_queued_${i}`,
          tmdbId: 3000 + i,
          type: "movie",
          title: `排队影片 ${i}`,
          originalTitle: `Queued ${i}`,
          year: 2026,
          aliases: [],
        },
        season: {
          id: `season_queued_${i}`,
          mediaTitleId: `title_queued_${i}`,
          seasonNumber: 1,
          status: "active",
          qualityPreference: "1080p",
          storageDirectoryId: "",
          totalEpisodes: 1,
          latestAiredEpisode: 1,
          latestAiredSource: "metadata",
        },
        workflowRun: {
          id: `run_queued_${i}`,
          trackedSeasonId: `season_queued_${i}`,
          kind: "movie_init",
          status: i % 2 === 0 ? "queued" : "running",
          startedAt: "2027-01-02T11:00:00Z",
          finishedAt: null,
          auditEvents: [],
        },
        episodes: [],
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
    }

    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_1",
      title: {
        id: "title_fresh_acquired",
        tmdbId: 9001,
        type: "movie",
        title: "新入库影片",
        originalTitle: "Fresh Movie",
        year: 2026,
        aliases: [],
      },
      season: {
        id: "season_fresh_1",
        mediaTitleId: "title_fresh_acquired",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "1080p",
        storageDirectoryId: "dir_fresh",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "run_fresh_movie",
        trackedSeasonId: "season_fresh_1",
        kind: "movie_init",
        status: "succeeded",
        startedAt: "2027-01-02T10:00:00Z",
        finishedAt: "2027-01-02T10:02:00Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "season_fresh_1",
          episodeCode: "MOVIE",
          airDate: "2026-10-01",
          title: "正片",
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileIds: ["f_fresh_movie"],
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const with55Active = await buildPulsePayload({ repo, env, now, preview: true });
    expect(with55Active.funnel.acquisitionSucceeded24h).toBe(true);
  });

  it("persists 24h error backoff across process restarts and clears it on opt-out or eventual 2xx", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };
    await enableTelemetryOptIn(repo, env);

    const t0 = Date.parse("2027-01-02T08:00:00Z");
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("upstream error", { status: 500 }))
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202 }));

    const first = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: fetchSpy,
      now: new Date(t0),
    });
    expect(first).toEqual({ status: "backed_off_24h" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await repo.getSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY)).toBe(
      String(t0 + PULSE_ERROR_BACKOFF_MS),
    );

    // Simulate process/container restart: wipe all in-memory state
    __resetPulseStateForTests();

    // 10 hours later after restart -> still blocked by persisted backoff with 0 network calls!
    const afterRestart = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: fetchSpy,
      now: new Date(t0 + 10 * 3600_000),
    });
    expect(afterRestart).toEqual({ status: "backed_off_24h" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Simulate another restart right after 24h expires -> succeeds and clears persisted backoff key
    __resetPulseStateForTests();
    const afterExpiry = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: fetchSpy,
      now: new Date(t0 + PULSE_ERROR_BACKOFF_MS + 1_000),
    });
    expect(afterExpiry.status).toBe("sent");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(await repo.getSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY)).toBeNull();

    // Trigger another network throw -> backoff persisted -> disableTelemetryOptIn purges backoff key
    __resetPulseStateForTests();
    fetchSpy.mockRejectedValueOnce(new Error("ECONNRESET"));
    const t2 = t0 + 2 * PULSE_ERROR_BACKOFF_MS;
    await setVirtualEmbyEnabled(repo, true);
    expect(
      await runPulseFlushIfDue({ repo, env, fetchImpl: fetchSpy, now: new Date(t2) }),
    ).toEqual({ status: "backed_off_24h" });
    expect(await repo.getSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY)).toBe(
      String(t2 + PULSE_ERROR_BACKOFF_MS),
    );

    await disableTelemetryOptIn(repo);
    expect(await repo.getSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY)).toBeNull();
  });

  it("caps support bundle workflowsLast7d sample at 500 and marks truncated=true when >500 runs exist", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };

    for (let i = 1; i <= 505; i += 1) {
      await repo.saveWorkflowRunSnapshot({
        accountId: DEFAULT_ACCOUNT_ID,
        connectedStorageId: "cs_bulk",
        title: {
          id: "title_bulk",
          tmdbId: 8888,
          type: "tv",
          title: "大批量巡检测试",
          originalTitle: "Bulk Test",
          year: 2026,
          aliases: [],
        },
        season: {
          id: "season_bulk_1",
          mediaTitleId: "title_bulk",
          seasonNumber: 1,
          status: "active",
          qualityPreference: "1080p",
          storageDirectoryId: "dir_bulk",
          totalEpisodes: 12,
          latestAiredEpisode: 6,
          latestAiredSource: "metadata",
        },
        workflowRun: {
          id: `run_bulk_${String(i).padStart(4, "0")}`,
          trackedSeasonId: "season_bulk_1",
          kind: "type3_monitor",
          status: "succeeded",
          startedAt: "2027-01-02T01:00:00Z",
          finishedAt: "2027-01-02T01:01:00Z",
          auditEvents: [],
        },
        episodes: [],
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
    }

    const bundle = await buildSanitizedSupportBundle({
      repo,
      accountId: DEFAULT_ACCOUNT_ID,
      env,
      now: new Date("2027-01-02T05:00:00Z"),
      probeUpdater: false,
    });
    expect(bundle.workflowsLast7d.sampleLimit).toBe(500);
    expect(bundle.workflowsLast7d.truncated).toBe(true);
    const totalCounted = bundle.workflowsLast7d.countsByKindAndStatus.reduce(
      (sum, row) => sum + row.count,
      0,
    );
    expect(totalCounted).toBe(500);
  });

  it("deduplicates active non-movie tracked seasonIds across multiple drives before bucketing trackedSeasonsBucket", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };

    // 3 active TV seasons replicated across 2 connected drives = 6 per-drive rows, but only 3 distinct seasons ("1-5", NOT "6-20")
    for (const storageId of ["cs_drive_a", "cs_drive_b"]) {
      for (const seasonNumber of [1, 2, 3]) {
        await repo.saveWorkflowRunSnapshot({
          accountId: DEFAULT_ACCOUNT_ID,
          connectedStorageId: storageId,
          title: {
            id: "title_multidrive_tv",
            tmdbId: 77001,
            type: "tv",
            title: "多盘追更剧集",
            originalTitle: "Multi-Drive Show",
            year: 2026,
            aliases: [],
          },
          season: {
            id: `season_multidrive_s${seasonNumber}`,
            mediaTitleId: "title_multidrive_tv",
            seasonNumber,
            status: "active",
            qualityPreference: "1080p",
            storageDirectoryId: `dir_${storageId}_${seasonNumber}`,
            totalEpisodes: 12,
            latestAiredEpisode: 4,
            latestAiredSource: "metadata",
          },
          workflowRun: {
            id: `run_md_${storageId}_s${seasonNumber}`,
            trackedSeasonId: `season_multidrive_s${seasonNumber}`,
            kind: "type2_init",
            status: "succeeded",
            startedAt: "2027-01-01T10:00:00Z",
            finishedAt: "2027-01-01T10:05:00Z",
            auditEvents: [],
          },
          episodes: [],
          resourceSnapshots: [],
          decisions: [],
          transferAttempts: [],
          notifications: [],
        });
      }
    }

    // Plus 3 graduated ("completed") seasons across 2 drives -> must not inflate active trackedSeasonsBucket
    for (const storageId of ["cs_drive_a", "cs_drive_b"]) {
      for (const seasonNumber of [4, 5, 6]) {
        await repo.saveWorkflowRunSnapshot({
          accountId: DEFAULT_ACCOUNT_ID,
          connectedStorageId: storageId,
          title: {
            id: "title_multidrive_tv",
            tmdbId: 77001,
            type: "tv",
            title: "多盘追更剧集",
            originalTitle: "Multi-Drive Show",
            year: 2026,
            aliases: [],
          },
          season: {
            id: `season_multidrive_s${seasonNumber}`,
            mediaTitleId: "title_multidrive_tv",
            seasonNumber,
            status: "completed",
            qualityPreference: "1080p",
            storageDirectoryId: `dir_${storageId}_${seasonNumber}`,
            totalEpisodes: 12,
            latestAiredEpisode: 12,
            latestAiredSource: "metadata",
          },
          workflowRun: {
            id: `run_md_done_${storageId}_s${seasonNumber}`,
            trackedSeasonId: `season_multidrive_s${seasonNumber}`,
            kind: "type1_package_init",
            status: "succeeded",
            startedAt: "2027-01-01T09:00:00Z",
            finishedAt: "2027-01-01T09:05:00Z",
            auditEvents: [],
          },
          episodes: [],
          resourceSnapshots: [],
          decisions: [],
          transferAttempts: [],
          notifications: [],
        });
      }
    }

    const rawStates = await repo.listTrackedSeasonStates({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: null,
    });
    expect(rawStates).toHaveLength(12); // 6 seasons * 2 drives

    const payload = await buildPulsePayload({
      repo,
      env,
      now: new Date("2027-01-02T10:00:00Z"),
      preview: true,
    });
    expect(payload.funnel.trackedSeasonsBucket).toBe("1-5");
  });

  it("resets telemetry_opt_in cleanly on MEDIARY_TELEMETRY_DISABLED=1 cleanup so later removing the env lock leaves diagnostics cleanly OFF", async () => {
    const repo = new InMemoryWorkflowRepository();
    const normalEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };
    const lockedEnv: NodeJS.ProcessEnv = {
      ...normalEnv,
      MEDIARY_TELEMETRY_DISABLED: "1",
    };

    const initialEnable = await enableTelemetryOptIn(repo, normalEnv);
    expect(initialEnable.ok).toBe(true);
    expect(await repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY)).toBe("1");

    // Restart with MEDIARY_TELEMETRY_DISABLED=1 -> passive cleanup wipes install_id AND resets telemetry_opt_in
    __resetPulseStateForTests();
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 202 }),
    );
    const lockedFlush = await runPulseFlushIfDue({
      repo,
      env: lockedEnv,
      fetchImpl: fetchSpy,
      now: new Date("2027-01-02T10:00:00Z"),
    });
    expect(lockedFlush).toEqual({ status: "disabled_by_env" });
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY)).toBeNull();

    // Later remove MEDIARY_TELEMETRY_DISABLED and restart -> Settings shows OFF and worker cleanly stays opted_out
    __resetPulseStateForTests();
    const viewAfterUnlock = await getTelemetrySettingsView(repo, normalEnv);
    expect(viewAfterUnlock).toEqual({ optIn: false, envDisabled: false });

    const unlockedFlush = await runPulseFlushIfDue({
      repo,
      env: normalEnv,
      fetchImpl: fetchSpy,
      now: new Date("2027-01-02T11:00:00Z"),
    });
    expect(unlockedFlush).toEqual({ status: "opted_out" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Re-enabling explicitly mints a fresh UUID and resumes normal flushes
    const reEnabled = await enableTelemetryOptIn(repo, normalEnv);
    expect(reEnabled.ok).toBe(true);
    const sentAfterReEnable = await runPulseFlushIfDue({
      repo,
      env: normalEnv,
      fetchImpl: fetchSpy,
      now: new Date("2027-01-02T12:00:00Z"),
    });
    expect(sentAfterReEnable.status).toBe("sent");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves replacement UUID and avoids sending retired UUID or polluting throttle/backoff state during concurrent OFF -> ON rotation", async () => {
    const repo = new InMemoryWorkflowRepository();
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      MEDIA_TRACK_APP_VERSION: "v2027.01.02",
    };

    // 1) Pre-flight OFF -> ON rotation while buildPulsePayload is querying DB (before fetch)
    const s1 = await enableTelemetryOptIn(repo, env);
    if (!s1.ok) throw new Error("expected s1");

    let rotatedPreFlightId = "";
    const origListStorages = repo.listConnectedStorages.bind(repo);
    vi.spyOn(repo, "listConnectedStorages").mockImplementationOnce(async (accountId) => {
      await disableTelemetryOptIn(repo);
      const s2 = await enableTelemetryOptIn(repo, env);
      if (!s2.ok) throw new Error("expected s2");
      rotatedPreFlightId = s2.installId;
      return origListStorages(accountId);
    });

    const preFlightFetch = vi.fn<typeof fetch>();
    const preFlightOutcome = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: preFlightFetch,
      now: new Date("2027-01-02T10:00:00Z"),
    });
    expect(preFlightOutcome).toEqual({ status: "aborted_opted_out" });
    expect(preFlightFetch).not.toHaveBeenCalled(); // retired s1.installId NEVER sent!
    expect(rotatedPreFlightId).not.toBe(s1.installId);
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBe(rotatedPreFlightId); // replacement s2 intact!

    // 2) Mid-flight OFF -> ON rotation during 202 response: must NOT write s2's digest/throttle onto s3 or delete s3
    let rotatedMidSuccessId = "";
    const midSuccessFetch = vi.fn<typeof fetch>(async () => {
      await disableTelemetryOptIn(repo);
      const s3 = await enableTelemetryOptIn(repo, env);
      if (!s3.ok) throw new Error("expected s3");
      rotatedMidSuccessId = s3.installId;
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    });
    const midSuccessOutcome = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: midSuccessFetch,
      now: new Date("2027-01-02T10:05:00Z"),
    });
    expect(midSuccessOutcome).toEqual({ status: "aborted_opted_out" });
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBe(rotatedMidSuccessId);
    expect(await repo.getSetting(TELEMETRY_LAST_SENT_AT_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_LAST_SENT_HASH_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY)).toBeNull();

    // 3) Mid-flight OFF -> ON rotation during 500 error: must NOT poison s4 with 24h backoff or delete s4
    let rotatedMidErrorId = "";
    const midErrorFetch = vi.fn<typeof fetch>(async () => {
      await disableTelemetryOptIn(repo);
      const s4 = await enableTelemetryOptIn(repo, env);
      if (!s4.ok) throw new Error("expected s4");
      rotatedMidErrorId = s4.installId;
      return new Response("server error", { status: 500 });
    });
    const midErrorOutcome = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: midErrorFetch,
      now: new Date("2027-01-02T10:10:00Z"),
    });
    expect(midErrorOutcome).toEqual({ status: "aborted_opted_out" });
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBe(rotatedMidErrorId);
    expect(await repo.getSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY)).toBeNull();

    // And the fresh replacement session s4 can flush immediately on the next tick!
    const cleanFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 202 }),
    );
    const cleanSent = await runPulseFlushIfDue({
      repo,
      env,
      fetchImpl: cleanFetch,
      now: new Date("2027-01-02T10:11:00Z"),
    });
    expect(cleanSent.status).toBe("sent");
    if (cleanSent.status === "sent") {
      expect(cleanSent.payload.installId).toBe(rotatedMidErrorId);
    }
  });

  it("retries MEDIARY_TELEMETRY_DISABLED cleanup after transient DB errors and wipes leftover throttle keys", async () => {
    const repo = new InMemoryWorkflowRepository();
    const optedIn = await enableTelemetryOptIn(repo, { NODE_ENV: "production" });
    expect(optedIn.ok).toBe(true);
    await repo.setSetting(TELEMETRY_LAST_SENT_DAY_SETTING_KEY, "2027-01-02");
    await repo.setSetting(TELEMETRY_LAST_SENT_HASH_SETTING_KEY, "a".repeat(64));
    await repo.setSetting(TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY, "2");

    __resetPulseStateForTests();
    let failFirstDelete = true;
    const origDelete = repo.deleteSetting.bind(repo);
    vi.spyOn(repo, "deleteSetting").mockImplementation(async (key: string) => {
      if (failFirstDelete && key === TELEMETRY_INSTALL_ID_SETTING_KEY) {
        failFirstDelete = false;
        throw new Error("transient sqlite busy");
      }
      return origDelete(key);
    });

    const lockedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      MEDIARY_TELEMETRY_DISABLED: "1",
    };
    // First tick encounters transient DB failure -> must NOT permanently mark envCleanupDone
    expect(await runPulseFlushIfDue({ repo, env: lockedEnv })).toEqual({
      status: "disabled_by_env",
    });
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).not.toBeNull();

    // Second tick succeeds and purges remaining identity + throttle keys even though opt_in was already deleted
    expect(await runPulseFlushIfDue({ repo, env: lockedEnv })).toEqual({
      status: "disabled_by_env",
    });
    expect(await repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_LAST_SENT_DAY_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_LAST_SENT_HASH_SETTING_KEY)).toBeNull();
    expect(await repo.getSetting(TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY)).toBeNull();
  });

  it("allowlists updater phase and normalizes or rejects updater finishedAt in support bundle", async () => {
    const { sanitizeUpdaterFinishedAt, sanitizeUpdaterPhase } = await import("./support-bundle");
    expect(sanitizeUpdaterPhase("done")).toBe("done");
    expect(sanitizeUpdaterPhase("rolled_back")).toBe("rolled_back");
    expect(sanitizeUpdaterPhase("arbitrary:/app/data/secret")).toBe("unknown");
    expect(sanitizeUpdaterPhase(123)).toBe("unknown");

    expect(sanitizeUpdaterFinishedAt("2027-01-02T05:30:00+08:00")).toBe(
      "2027-01-01T21:30:00.000Z",
    );
    expect(sanitizeUpdaterFinishedAt("2027-01-02T05:30:00.123Z")).toBe(
      "2027-01-02T05:30:00.123Z",
    );
    expect(sanitizeUpdaterFinishedAt("not-a-timestamp /secret/token")).toBeNull();
    expect(sanitizeUpdaterFinishedAt("2027-02-30T99:99:99Z")).toBeNull();
    expect(sanitizeUpdaterFinishedAt({ nested: "leak" })).toBeNull();
  });
});
