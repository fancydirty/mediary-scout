import {
  DEFAULT_ACCOUNT_ID,
  isVirtualEmbyEnabled,
  llmConfigError,
  type WorkflowRepository,
} from "@media-track/workflow";
import { isFreeLlmPreset } from "@media-track/workflow/model-gate-shared";
import { isAutoUpdatePaused } from "../auto-update-schedule";
import { installedCapabilities, readConnectorBindings } from "../connector-registry";
import { isDemoModeFromEnv } from "../demo-mode";
import { resolveIsDesktop } from "../playback-mode";
import { getUpdaterStatus, isUpdaterInstalled } from "../updater-client";
import {
  AUTO_UPDATE_FAIL_STREAK_SETTING_KEY,
  getAccountScopedSettings,
  getAssrtToken,
  getAutoUpdateSettings,
  getProwlarrConfig,
  getSubdlApiKey,
  parseAutoUpdateFailStreak,
  resolveAgentModelConfig,
} from "../workflow-runtime";
import {
  getTelemetrySettingsView,
  getTodayDiagnosticErrors,
  readLanAuthEnabledForDiagnostics,
  readLegacyPan115Connected,
  readRemoteAccessModeSideEffectFree,
  resolvePulseAppVersion,
  resolvePulseArch,
  resolvePulsePlatform,
  resolvePulseSyncRole,
} from "./pulse";
import {
  isPulseDriveProvider,
  SUPPORT_BUNDLE_WORKFLOW_SAMPLE_LIMIT,
  type SanitizedSupportBundleV1,
} from "./pulse-schema";

const ALLOWED_WORKFLOW_KINDS = new Set<
  SanitizedSupportBundleV1["workflowsLast7d"]["countsByKindAndStatus"][number]["kind"]
>([
  "type1_package_init",
  "type2_init",
  "type3_monitor",
  "movie_init",
  "replace_request",
]);

const ALLOWED_WORKFLOW_STATUSES = new Set<
  SanitizedSupportBundleV1["workflowsLast7d"]["countsByKindAndStatus"][number]["status"]
>([
  "queued",
  "running",
  "succeeded",
  "failed",
  "partial",
  "no_coverage",
  "reserved",
]);

const ALLOWED_UPDATER_PHASES = new Set<string>([
  "idle",
  "waiting",
  "backing_up",
  "building",
  "switching",
  "verifying",
  "done",
  "rolled_back",
  "failed",
]);

const ISO_8601_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function sanitizeUpdaterPhase(phase: unknown): string {
  return typeof phase === "string" && ALLOWED_UPDATER_PHASES.has(phase)
    ? phase
    : "unknown";
}

export function sanitizeUpdaterFinishedAt(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || !ISO_8601_TIMESTAMP_RE.test(trimmed)) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

type AllowedWorkflowKind =
  SanitizedSupportBundleV1["workflowsLast7d"]["countsByKindAndStatus"][number]["kind"];
type AllowedWorkflowStatus =
  SanitizedSupportBundleV1["workflowsLast7d"]["countsByKindAndStatus"][number]["status"];

function classifyFrozenReason(reason: string | null): "auth_expired" | "other" {
  if (!reason) return "other";
  if (/cookie|token|auth|expire|401|403|登录|认证|失效|过期/i.test(reason)) {
    return "auth_expired";
  }
  return "other";
}

function classifySpaceBucket(
  space: { totalBytes: number; usedBytes: number } | null | undefined,
): "unknown" | "ok" | "tight_85pct" | "full_100pct" {
  if (!space || !Number.isFinite(space.totalBytes) || space.totalBytes <= 0) {
    return "unknown";
  }
  if (space.usedBytes >= space.totalBytes) return "full_100pct";
  if (space.usedBytes / space.totalBytes >= 0.85) return "tight_85pct";
  return "ok";
}

function resolveDbEngine(env: NodeJS.ProcessEnv): "postgres" | "sqlite" {
  if (resolveIsDesktop(env) || Boolean(env.MEDIA_TRACK_SQLITE_PATH?.trim())) {
    return "sqlite";
  }
  if (Boolean(env.MEDIA_TRACK_POSTGRES_URL?.trim())) {
    return "postgres";
  }
  return "sqlite";
}

function isExaMcpEnabledForEnv(env: NodeJS.ProcessEnv): boolean {
  return (
    env.MEDIA_TRACK_EXA_MCP !== "0" &&
    env.MEDIA_TRACK_PLATFORM_KIND !== "mobile" &&
    !isDemoModeFromEnv(env) &&
    env.MEDIA_TRACK_WORKFLOW_ADAPTER !== "fake"
  );
}

export interface BuildSupportBundleOptions {
  repo: WorkflowRepository;
  accountId?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  probeUpdater?: boolean;
}

/**
 * Generates a strictly allowlisted local diagnostic bundle (`SanitizedSupportBundleV1`)
 * containing ONLY enum codes, booleans, and counts — zero media titles, file paths,
 * drive UIDs, CIDs, Cookies, tokens, URLs, private model names, `telemetry_install_id`,
 * or `updater.logTail`.
 */
export async function buildSanitizedSupportBundle(
  options: BuildSupportBundleOptions,
): Promise<SanitizedSupportBundleV1> {
  const {
    repo,
    accountId = DEFAULT_ACCOUNT_ID,
    env = process.env,
    now = new Date(),
    probeUpdater = true,
  } = options;

  const desktop = resolveIsDesktop(env);
  const settings = getAccountScopedSettings(accountId, repo);
  const sevenDaysAgoIso = new Date(now.getTime() - 7 * 86_400_000).toISOString();

  const [
    telemetryView,
    appVersion,
    syncRole,
    virtualEmbyEnabled,
    lanAuthEnabled,
    connectedStorages,
    legacy115,
    llmCfg,
    prowlarrCfg,
    connectorBindings,
    assrtToken,
    subdlKey,
    runs7d,
  ] = await Promise.all([
    getTelemetrySettingsView(repo, env),
    resolvePulseAppVersion(env),
    resolvePulseSyncRole(repo, accountId),
    desktop ? Promise.resolve(false) : isVirtualEmbyEnabled(repo),
    readLanAuthEnabledForDiagnostics(repo, env),
    repo.listConnectedStorages(accountId),
    readLegacyPan115Connected(repo, env),
    resolveAgentModelConfig(settings, "default", env, false),
    getProwlarrConfig(settings, env),
    readConnectorBindings(repo, accountId).catch(() => []),
    getAssrtToken(settings),
    getSubdlApiKey(settings),
    repo.listWorkflowRunActivity({
      accountId,
      finishedSince: sevenDaysAgoIso,
      limit: SUPPORT_BUNDLE_WORKFLOW_SAMPLE_LIMIT + 1,
    }),
  ]);

  const drives: SanitizedSupportBundleV1["drives"] = [];
  let hasConnectedPan115Row = false;
  for (const row of connectedStorages) {
    if (!isPulseDriveProvider(row.provider)) continue;
    if (row.provider === "pan115") hasConnectedPan115Row = true;
    let cachedSpace: { totalBytes: number; usedBytes: number } | null = null;
    if (typeof repo.getDriveSpaceCache === "function") {
      try {
        cachedSpace = await repo.getDriveSpaceCache(row.id);
      } catch {
        cachedSpace = null;
      }
    }
    drives.push({
      provider: row.provider,
      source: "connected_storage",
      status: row.status,
      frozenReasonCode: row.status === "frozen" ? classifyFrozenReason(row.frozenReason) : null,
      provisioned: Boolean(row.tvCid && row.moviesCid && row.animeCid),
      spaceBucket: classifySpaceBucket(cachedSpace),
    });
  }
  if (legacy115.connected && (!hasConnectedPan115Row || legacy115.source === "env")) {
    drives.push({
      provider: "pan115",
      source: "legacy_env",
      status: "active",
      frozenReasonCode: null,
      provisioned: true,
      spaceBucket: "unknown",
    });
  }

  const llmError = Boolean(llmConfigError(llmCfg));
  const usingFreePreset = Boolean(llmCfg.source === "free-preset" || isFreeLlmPreset(llmCfg));
  const llmSource: SanitizedSupportBundleV1["services"]["llm"]["source"] =
    !llmCfg.modelId && !llmCfg.baseURL
      ? "unconfigured"
      : llmCfg.source === "db" ||
          llmCfg.source === "env" ||
          llmCfg.source === "synced" ||
          llmCfg.source === "free-preset"
        ? llmCfg.source
        : "unconfigured";

  const hasProwlarrUrl = Boolean(prowlarrCfg.baseURL?.trim());
  const hasProwlarrKey = Boolean(prowlarrCfg.apiKey?.trim());
  const prowlarrStatus: SanitizedSupportBundleV1["services"]["prowlarr"]["status"] =
    hasProwlarrUrl && hasProwlarrKey
      ? "configured"
      : hasProwlarrUrl || hasProwlarrKey
        ? "incomplete"
        : "unconfigured";

  const connectors: SanitizedSupportBundleV1["services"]["connectors"] = connectorBindings.map(
    ({ item }, idx) => {
      const caps = installedCapabilities(item);
      const subtitleHealth = item.lastSubtitleFetch ?? item.lastSubtitleSearch;
      return {
        index: idx + 1,
        enabled: item.enabled,
        networkClass: item.networkClass ?? "unknown",
        hasToken: item.hasToken,
        mediaChannels: [...caps.media],
        subtitlesCapability: caps.subtitles === "text-v1" ? "text-v1" : "none",
        probeStatus: item.lastProbe?.status ?? "untested",
        searchStatus: item.lastHealth?.status ?? "untested",
        subtitleStatus: subtitleHealth?.status ?? "untested",
      };
    },
  );

  const truncated = runs7d.length > SUPPORT_BUNDLE_WORKFLOW_SAMPLE_LIMIT;
  const sampledRuns7d = truncated
    ? runs7d.slice(0, SUPPORT_BUNDLE_WORKFLOW_SAMPLE_LIMIT)
    : runs7d;
  let activeCount = 0;
  const runBuckets = new Map<string, { kind: AllowedWorkflowKind; status: AllowedWorkflowStatus; count: number }>();
  for (const entry of sampledRuns7d) {
    const kind = entry.workflowRun.kind;
    const status = entry.workflowRun.status;
    if (status === "queued" || status === "running") {
      activeCount += 1;
    }
    if (
      ALLOWED_WORKFLOW_KINDS.has(kind as AllowedWorkflowKind) &&
      ALLOWED_WORKFLOW_STATUSES.has(status as AllowedWorkflowStatus)
    ) {
      const k = `${kind}:${status}`;
      const existing = runBuckets.get(k);
      if (existing) {
        existing.count += 1;
      } else {
        runBuckets.set(k, {
          kind: kind as AllowedWorkflowKind,
          status: status as AllowedWorkflowStatus,
          count: 1,
        });
      }
    }
  }
  const countsByKindAndStatus = [...runBuckets.values()].sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.status.localeCompare(b.status),
  );

  let updater: SanitizedSupportBundleV1["updater"];
  if (desktop) {
    updater = { mode: "desktop" };
  } else {
    const [updaterStatus, installedFlag, autoSettings, rawFailStreak] = await Promise.all([
      probeUpdater ? getUpdaterStatus().catch(() => null) : Promise.resolve(null),
      probeUpdater ? isUpdaterInstalled().catch(() => false) : Promise.resolve(false),
      getAutoUpdateSettings(repo),
      repo.getSetting(AUTO_UPDATE_FAIL_STREAK_SETTING_KEY).then(parseAutoUpdateFailStreak),
    ]);
    const updaterInstalled = updaterStatus !== null || installedFlag;
    updater = {
      mode: "self_host",
      updaterInstalled,
      phase: updaterStatus ? sanitizeUpdaterPhase(updaterStatus.phase) : "unreachable",
      pendingRestore: Boolean(updaterStatus?.pendingRestore),
      needsManualRecovery: Boolean(updaterStatus?.needsManualRecovery),
      servingUnknown: Boolean(updaterStatus?.servingUnknown),
      finishedAt: sanitizeUpdaterFinishedAt(updaterStatus?.finishedAt),
      autoUpdateEnabled: autoSettings.enabled,
      autoUpdatePaused: isAutoUpdatePaused(rawFailStreak, updaterStatus?.targetTag ?? undefined),
    };
  }

  return {
    bundleVersion: 1,
    generatedAt: now.toISOString(),
    telemetry: {
      optIn: telemetryView.optIn,
      envDisabled: telemetryView.envDisabled,
    },
    system: {
      appVersion,
      platform: resolvePulsePlatform(env),
      arch: resolvePulseArch(),
      dbEngine: resolveDbEngine(env),
      desktop,
      syncRole,
      virtualEmbyEnabled,
      remoteAccessMode: readRemoteAccessModeSideEffectFree(env),
      lanAuthEnabled,
    },
    drives,
    services: {
      llm: {
        configured: Boolean(llmCfg.modelId && !llmError && !usingFreePreset),
        usingFreePreset,
        source: llmSource,
        hasConfigError: llmError,
      },
      prowlarr: {
        status: prowlarrStatus,
        fromEnv: Boolean(env.PROWLARR_BASE_URL?.trim()),
      },
      exaMcpEnabled: isExaMcpEnabledForEnv(env),
      connectors,
      subtitles: {
        assrtConfigured: Boolean(assrtToken?.trim()),
        subdlConfigured: Boolean(subdlKey?.trim()),
      },
    },
    workflowsLast7d: {
      windowDays: 7,
      sampleLimit: SUPPORT_BUNDLE_WORKFLOW_SAMPLE_LIMIT,
      truncated,
      activeCount,
      countsByKindAndStatus,
      todayDiagnosticErrors: getTodayDiagnosticErrors(now, env),
    },
    updater,
  };
}
