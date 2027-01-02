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
import { CONNECTOR_REGISTRY_KEY } from "../connector-registry";
import { connectorFixture } from "../connector-test-fixtures";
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
    expect(bundle.workflowsLast7d.countsByKindAndStatus).toEqual([
      { kind: "type2_init", status: "failed", count: 1 },
    ]);
    expect(bundle.workflowsLast7d.todayDiagnosticErrors).toEqual([
      { subsystem: "drive_auth", code: "storage_frozen", count: 1 },
    ]);
  });
});
