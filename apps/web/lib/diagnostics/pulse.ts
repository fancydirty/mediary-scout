import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_ACCOUNT_ID,
  extractLandedMediaEvents,
  isVirtualEmbyEnabled,
  LAN_AUTH_SETTING_KEY,
  llmConfigError,
  type WorkflowRepository,
  type WorkflowRunActivity,
} from "@media-track/workflow";
import { isFreeLlmPreset } from "@media-track/workflow/model-gate-shared";
import {
  installedCapabilities,
  missingSourceKey,
  readConnectorBindings,
} from "../connector-registry";
import { isDemoModeFromEnv } from "../demo-mode";
import { readBuildCommit } from "../deployment-update-server";
import { resolveIsDesktop } from "../playback-mode";
import { isProxyIngressConfigured } from "../request-boundary";
import { getCinemaRole } from "../sync/access";
import { isUpdateHoldActive } from "../update-hold";
import {
  getAccountScopedSettings,
  getAssrtToken,
  getProwlarrConfig,
  getSubdlApiKey,
  getWorkflowRepository,
  resolveAgentModelConfig,
} from "../workflow-runtime";
import {
  addUtcDays,
  formatUtcDay,
  isPulseDriveProvider,
  isValidAppVersion,
  parseUtcDayEpochMs,
  PULSE_ENDPOINT_URL,
  PULSE_MAX_BODY_BYTES,
  PULSE_MAX_DRIVES,
  PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID,
  PULSE_SCHEMA_VERSION,
  TELEMETRY_BACKOFF_UNTIL_SETTING_KEY,
  TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY,
  TELEMETRY_INSTALL_ID_SETTING_KEY,
  TELEMETRY_LAST_SENT_AT_SETTING_KEY,
  TELEMETRY_LAST_SENT_DAY_SETTING_KEY,
  TELEMETRY_LAST_SENT_HASH_SETTING_KEY,
  TELEMETRY_OPT_IN_SETTING_KEY,
  UUID_V4_RE,
  type PulseArch,
  type PulseDriveProvider,
  type PulseLibraryTitlesBucket,
  type PulsePayloadV1,
  type PulsePlatform,
  type PulseRemoteAccessMode,
  type PulseSyncRole,
  type PulseTrackedSeasonsBucket,
} from "./pulse-schema";
import {
  __resetPulseStateForTests,
  classifyDiagnosticErrorCode,
  clearPendingDiagnosticErrors,
  getPulseState,
  getTodayDiagnosticErrors,
  isTelemetryEnvDisabled,
  recordDiagnosticError,
} from "./pulse-state";

export {
  __resetPulseStateForTests,
  classifyDiagnosticErrorCode,
  clearPendingDiagnosticErrors,
  getTodayDiagnosticErrors,
  isTelemetryEnvDisabled,
  recordDiagnosticError,
};

export const PULSE_MIN_FLUSH_INTERVAL_MS = 6 * 3600_000; // 6 hours minimum between flushes
export const PULSE_MAX_FLUSHES_PER_UTC_DAY = 3; // max 3 flushes per UTC day
export const PULSE_ERROR_BACKOFF_MS = 24 * 3600_000; // 24 hours hard backoff on any error / 4xx / 5xx
export const PULSE_SETTINGS_POLL_INTERVAL_MS = 10 * 60_000; // check app_settings at most every 10m when idle
const PULSE_HTTP_TIMEOUT_MS = 5_000;

export async function getTelemetrySettingsView(
  repo: Pick<WorkflowRepository, "getSetting">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ optIn: boolean; envDisabled: boolean }> {
  const envDisabled = isTelemetryEnvDisabled(env);
  if (envDisabled || isDemoModeFromEnv(env)) {
    if (env === process.env) {
      const state = getPulseState();
      state.optedIn = false;
      state.checkedAtMs = Date.now();
    }
    return { optIn: false, envDisabled };
  }
  const [rawOptIn, rawInstallId] = await Promise.all([
    repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY),
    repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY),
  ]);
  const optIn = rawOptIn === "1" && isStoredInstallIdValid(rawInstallId?.trim());
  if (env === process.env) {
    const state = getPulseState();
    state.optedIn = optIn;
    state.checkedAtMs = Date.now();
  }
  return { optIn, envDisabled: false };
}

function isStoredInstallIdValid(value: string | null | undefined): value is string {
  return Boolean(
    value &&
      value !== PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID &&
      UUID_V4_RE.test(value),
  );
}

async function ensurePersistedInstallId(
  repo: Pick<WorkflowRepository, "getSetting" | "setSetting" | "setSettingIfAbsent">,
): Promise<string> {
  const existing = (await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY))?.trim() ?? null;
  if (isStoredInstallIdValid(existing)) {
    return existing;
  }
  const freshId = randomUUID().toLowerCase();
  if (existing === null && typeof repo.setSettingIfAbsent === "function") {
    const winner = (await repo.setSettingIfAbsent(TELEMETRY_INSTALL_ID_SETTING_KEY, freshId)).trim();
    if (isStoredInstallIdValid(winner)) {
      return winner;
    }
  }
  await repo.setSetting(TELEMETRY_INSTALL_ID_SETTING_KEY, freshId);
  return freshId;
}

export async function enableTelemetryOptIn(
  repo: Pick<WorkflowRepository, "getSetting" | "setSetting" | "setSettingIfAbsent">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<
  | { ok: true; enabled: true; installId: string; message: string }
  | { ok: false; enabled: false; message: string }
> {
  if (isDemoModeFromEnv(env)) {
    return { ok: false, enabled: false, message: "演示模式下不会发送任何诊断数据。" };
  }
  if (isTelemetryEnvDisabled(env)) {
    return {
      ok: false,
      enabled: false,
      message: "已由环境变量 MEDIARY_TELEMETRY_DISABLED 锁定关闭。",
    };
  }
  const installId = await ensurePersistedInstallId(repo);
  await repo.setSetting(TELEMETRY_OPT_IN_SETTING_KEY, "1");

  const state = getPulseState();
  state.optedIn = true;
  state.checkedAtMs = Date.now();
  state.nextFlushCheckAtMs = 0;

  return {
    ok: true,
    enabled: true,
    installId,
    message: "已开启匿名诊断，随时可在此关闭并清除匿名安装 ID。",
  };
}

class PulseOptedOutError extends Error {
  override name = "PulseOptedOutError";
}

async function purgeTelemetryIdentityKeys(
  repo: Pick<WorkflowRepository, "deleteSetting">,
): Promise<void> {
  await Promise.all([
    repo.deleteSetting(TELEMETRY_INSTALL_ID_SETTING_KEY),
    repo.deleteSetting(TELEMETRY_LAST_SENT_DAY_SETTING_KEY),
    repo.deleteSetting(TELEMETRY_LAST_SENT_HASH_SETTING_KEY),
    repo.deleteSetting(TELEMETRY_LAST_SENT_AT_SETTING_KEY),
    repo.deleteSetting(TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY),
    repo.deleteSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY),
  ]);
}

export async function disableTelemetryOptIn(
  repo: Pick<WorkflowRepository, "setSetting" | "deleteSetting">,
): Promise<{ ok: true; enabled: false; message: string }> {
  const state = getPulseState();
  state.optedIn = false;
  state.checkedAtMs = Date.now();
  state.errors.clear();

  await repo.setSetting(TELEMETRY_OPT_IN_SETTING_KEY, "0");
  await purgeTelemetryIdentityKeys(repo);

  return {
    ok: true,
    enabled: false,
    message: "已关闭匿名诊断并删除本机匿名安装 ID。",
  };
}

export function resolvePulsePlatform(
  env: NodeJS.ProcessEnv = process.env,
  nodePlatform: NodeJS.Platform = process.platform,
  fsExistsSync: (p: string) => boolean = existsSync,
): PulsePlatform {
  if (resolveIsDesktop(env)) {
    if (nodePlatform === "darwin") return "macos";
    if (nodePlatform === "win32") return "windows";
    return "linux-other";
  }
  const inContainer =
    fsExistsSync("/.dockerenv") ||
    fsExistsSync("/run/.containerenv") ||
    fsExistsSync("/app/BUILD_COMMIT");
  if (inContainer) {
    return env.MEDIA_TRACK_SQLITE_PATH?.trim() ? "docker-sqlite" : "docker-pg";
  }
  if (nodePlatform === "darwin") return "macos";
  if (nodePlatform === "win32") return "windows";
  return "linux-other";
}

export function resolvePulseArch(nodeArch: string = process.arch): PulseArch {
  if (nodeArch === "arm64") return "arm64";
  if (nodeArch === "x64") return "x64";
  return "other";
}

export async function resolvePulseAppVersion(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const fromEnv = env.MEDIA_TRACK_APP_VERSION?.trim();
  if (fromEnv && isValidAppVersion(fromEnv)) {
    return fromEnv;
  }
  const buildCommit = await readBuildCommit();
  if (buildCommit && /^[0-9a-f]{7,40}$/i.test(buildCommit)) {
    return `git-${buildCommit.slice(0, 8).toLowerCase()}`;
  }
  return env.NODE_ENV === "production" ? "unknown" : "dev";
}

function readJsonEnabledFlag(filePath: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { enabled?: unknown };
    return parsed?.enabled === true;
  } catch {
    return false;
  }
}

/**
 * Side-effect-free remote access mode inspection.
 * NEVER calls `remoteAccess()` or `tailnetAccess()` factories (which register SIGTERM
 * listeners and spawn child tunnel helpers on first call).
 */
export function readRemoteAccessModeSideEffectFree(
  env: NodeJS.ProcessEnv = process.env,
): PulseRemoteAccessMode {
  if (resolveIsDesktop(env)) return "none";

  const g = globalThis as Record<
    symbol,
    { status?: () => { enabled?: boolean } } | undefined
  >;
  const dataDir = env.MEDIA_TRACK_DATA_DIR?.trim();

  const liveRemote = g[Symbol.for("mediary.remote-access.v1")]?.status?.();
  const openTunnelEnabled =
    liveRemote !== undefined
      ? liveRemote.enabled === true
      : Boolean(dataDir && readJsonEnabledFlag(path.join(dataDir, "remote-access", "access.json")));
  if (openTunnelEnabled) return "opentunnel";

  if (isProxyIngressConfigured(env) || Boolean(env.TUNNEL_TOKEN?.trim())) {
    return "custom_proxy";
  }

  const liveTailnet = g[Symbol.for("mediary.tailnet.v1")]?.status?.();
  const tailscaleEnabled =
    liveTailnet !== undefined
      ? liveTailnet.enabled === true
      : Boolean(dataDir && readJsonEnabledFlag(path.join(dataDir, "tailnet", "access.json")));
  if (tailscaleEnabled) return "tailscale";

  return "none";
}

export async function readLegacyPan115Connected(
  repo: Pick<WorkflowRepository, "getSetting">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ connected: boolean; source: "qr" | "env" | "none" }> {
  const dbCookie =
    (await repo.getSetting("pan115.cookie"))?.trim() ||
    (await repo.getSetting("pan115_cookie"))?.trim();
  if (dbCookie) {
    return { connected: true, source: "qr" };
  }
  if (env.PAN115_COOKIE?.trim()) {
    return { connected: true, source: "env" };
  }
  return { connected: false, source: "none" };
}

export async function readLanAuthEnabledForDiagnostics(
  repo: Pick<WorkflowRepository, "getSetting" | "getAccountById">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (resolveIsDesktop(env)) return false;
  try {
    const flagOn =
      env.MEDIA_TRACK_REQUIRE_LAN_AUTH?.trim() === "1" ||
      (await repo.getSetting(LAN_AUTH_SETTING_KEY)) === "1";
    if (!flagOn) return false;
    const owner = await repo.getAccountById(DEFAULT_ACCOUNT_ID);
    return Boolean(owner && owner.passwordHash.length > 0);
  } catch {
    return false;
  }
}

export async function resolvePulseSyncRole(
  repo: WorkflowRepository,
  accountId: string,
): Promise<PulseSyncRole> {
  try {
    const role = await getCinemaRole(accountId, repo);
    if (role === "host") return "host";
    if (role === "standalone") return "standalone";
    return "viewer";
  } catch {
    return "standalone";
  }
}

function toLibraryTitlesBucket(count: number): PulseLibraryTitlesBucket {
  if (count <= 0) return "0";
  if (count <= 5) return "1-5";
  if (count <= 20) return "6-20";
  if (count <= 100) return "21-100";
  return "100+";
}

function toTrackedSeasonsBucket(count: number): PulseTrackedSeasonsBucket {
  if (count <= 0) return "0";
  if (count <= 5) return "1-5";
  if (count <= 20) return "6-20";
  return "20+";
}

function isActiveWorkflowStatusForPulse(status: string): boolean {
  return status === "queued" || status === "running";
}

const PROGRESSIVE_ACTIVITY_LIMITS = [200, 600, 2_000] as const;

/**
 * Reads recently finished workflow runs even when >50 queued/running jobs sit ahead of
 * finished entries in `listWorkflowRunActivity` (`ORDER BY activeFirst, finishedAt DESC`).
 * Uses bounded progressive page sizes (200 -> 600 -> 2000) so typical instances run 1 query
 * and saturated queues never trigger unbounded full-table scans.
 */
async function loadRecentFinishedWorkflowRuns(
  repo: Pick<WorkflowRepository, "listWorkflowRunActivity">,
  accountId: string,
  cutoffIso: string,
): Promise<WorkflowRunActivity[]> {
  let rows: WorkflowRunActivity[] = [];
  for (const limit of PROGRESSIVE_ACTIVITY_LIMITS) {
    rows = await repo.listWorkflowRunActivity({ accountId, finishedSince: cutoffIso, limit });
    const saturatedByActive =
      rows.length >= limit &&
      isActiveWorkflowStatusForPulse(rows[rows.length - 1]!.workflowRun.status);
    if (!saturatedByActive) {
      break;
    }
  }
  return rows.filter(
    (item) =>
      (item.workflowRun.status === "succeeded" || item.workflowRun.status === "partial") &&
      item.workflowRun.finishedAt !== null &&
      item.workflowRun.finishedAt >= cutoffIso,
  );
}

export interface BuildPulsePayloadOptions {
  repo: WorkflowRepository;
  accountId?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  preview?: boolean;
}

export async function buildPulsePayload(
  options: BuildPulsePayloadOptions,
): Promise<PulsePayloadV1> {
  const {
    repo,
    accountId = DEFAULT_ACCOUNT_ID,
    env = process.env,
    now = new Date(),
    preview = false,
  } = options;

  const storedId = (await repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY))?.trim() ?? null;
  let installId: string;
  if (isStoredInstallIdValid(storedId)) {
    installId = storedId;
  } else if (preview) {
    // STRICT INVARIANT: Previewing while opted-out NEVER generates or writes an installId!
    installId = PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID;
  } else {
    // STRICT INVARIANT: Background flush NEVER creates/re-persists telemetry_install_id!
    // Only explicit `enableTelemetryOptIn()` creates an installId, eliminating concurrent opt-out races.
    throw new PulseOptedOutError(
      "Persisted telemetry_install_id is absent during non-preview flush",
    );
  }

  const desktop = resolveIsDesktop(env);
  const settings = getAccountScopedSettings(accountId, repo);
  const nowMs = now.getTime();
  const cutoffMs = nowMs - 86_400_000;
  const cutoffIso = new Date(cutoffMs).toISOString();

  const [
    appVersion,
    connectedStorages,
    legacy115,
    connectorBindings,
    prowlarrCfg,
    llmCfg,
    assrtToken,
    subdlKey,
    trackedStates,
    virtualEmby,
    lanAuthEnabled,
    syncRole,
    playbackRows,
    recentNotifications,
    recentFinishedRuns,
  ] = await Promise.all([
    resolvePulseAppVersion(env),
    repo.listConnectedStorages(accountId),
    readLegacyPan115Connected(repo, env),
    readConnectorBindings(repo, accountId).catch(() => []),
    getProwlarrConfig(settings, env),
    resolveAgentModelConfig(settings, "default", env, false),
    getAssrtToken(settings),
    getSubdlApiKey(settings),
    repo.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    desktop ? Promise.resolve(false) : isVirtualEmbyEnabled(repo),
    readLanAuthEnabledForDiagnostics(repo, env),
    resolvePulseSyncRole(repo, accountId),
    repo.listPlaybackProgress ? repo.listPlaybackProgress(accountId) : Promise.resolve([]),
    repo.listNotifications({
      accountId,
      connectedStorageId: null,
      since: cutoffIso,
      limit: 200,
    }),
    loadRecentFinishedWorkflowRuns(repo, accountId, cutoffIso),
  ]);

  // Collect any connected drive whose provider is in PULSE_DRIVE_PROVIDERS (all 7 drives including `pikpak`).
  const driveSet = new Set<PulseDriveProvider>();
  for (const drive of connectedStorages) {
    if (isPulseDriveProvider(drive.provider)) {
      driveSet.add(drive.provider);
    }
  }
  if (legacy115.connected) {
    driveSet.add("pan115");
  }
  const driveProviders = [...driveSet].sort().slice(0, PULSE_MAX_DRIVES);

  const activeConnectors = connectorBindings.filter(
    (b) => b.item.enabled && !missingSourceKey(b),
  );
  // Exclude subtitle-only connectors (`media: []`) so they only count toward `hasSubtitleKey`.
  const hasSearchConnector = Boolean(
    activeConnectors.some((b) => installedCapabilities(b.item).media.length > 0) ||
      (prowlarrCfg.baseURL?.trim() && prowlarrCfg.apiKey?.trim()),
  );

  // Exclude factory free-preset (`Kilo` free pool) so empty instances do not report 100% LLM configured.
  const hasLlmConfigured = Boolean(
    llmCfg?.modelId &&
      !llmConfigError(llmCfg) &&
      llmCfg.source !== "free-preset" &&
      !isFreeLlmPreset(llmCfg),
  );

  const hasSubtitleKey = Boolean(
    assrtToken?.trim() ||
      subdlKey?.trim() ||
      activeConnectors.some((b) => installedCapabilities(b.item).subtitles === "text-v1"),
  );

  const obtainedTitleIds = new Set<string>();
  const obtainedSeasonKeys = new Set<string>();
  const uniqueSeasonIds = new Set<string>();
  const activeTrackedSeriesSeasonIds = new Set<string>();
  for (const state of trackedStates) {
    uniqueSeasonIds.add(state.season.id);
    if (state.episodes.some((ep) => ep.obtained)) {
      obtainedTitleIds.add(state.title.id);
      obtainedSeasonKeys.add(`${state.title.id}:${state.season.seasonNumber}`);
    }
    if (state.title.type !== "movie" && state.season.status === "active") {
      activeTrackedSeriesSeasonIds.add(state.season.id);
    }
  }

  // Require real playback progress evidence (`positionTicks > 0` or watched-to-completion
  // with real media `durationTicks > 0`), excluding manual mark-unwatched / reset (`positionTicks === 0, played: false`)
  // and manual bulk mark-watched on unplayed items (`positionTicks === 0, durationTicks === 0`).
  const playbackSucceeded24h = playbackRows.some((row) => {
    const playedMs = Date.parse(row.lastPlayedAt);
    if (!Number.isFinite(playedMs) || playedMs < cutoffMs) {
      return false;
    }
    if (row.resetAt && Date.parse(row.resetAt) >= playedMs && row.positionTicks <= 0) {
      return false;
    }
    return row.positionTicks > 0 || (row.played && row.durationTicks > 0);
  });

  // 1) Landed media notifications (`acquired`, `replaced`, or episode reports with `newlyObtained.length > 0`)
  //    or first-time haul reports carrying `fileCount > 0`.
  let acquisitionSucceeded24h =
    extractLandedMediaEvents(recentNotifications).length > 0 ||
    recentNotifications.some(
      (n) =>
        n.kind !== "already_current" &&
        n.kind !== "daily_digest" &&
        typeof n.report?.fileCount === "number" &&
        n.report.fileCount > 0 &&
        (n.report.status === "complete" ||
          n.report.status === "airing" ||
          n.report.status === "partial"),
    );

  // 2) Batched physical `episode_copies` evidence recorded within the last 24h (O(1) single query).
  if (
    !acquisitionSucceeded24h &&
    uniqueSeasonIds.size > 0 &&
    typeof repo.listEpisodeCopiesForSeasons === "function"
  ) {
    const copies = await repo
      .listEpisodeCopiesForSeasons([...uniqueSeasonIds])
      .catch(() => []);
    acquisitionSucceeded24h = copies.some((copy) => {
      if (copy.fileStatus === "missing_on_drive" || copy.fileIds.length === 0) {
        return false;
      }
      const recordedMs = Date.parse(copy.recordedAt);
      return Number.isFinite(recordedMs) && recordedMs >= cutoffMs;
    });
  }

  // 3) Bounded progressive workflow run fallback for initial hauls (`movie_init`, `type1_package_init`, `type2_init`)
  //    that actually obtained episodes (or runs with explicit `progress.obtained > 0`), strictly excluding
  //    0-new-episode routine `type3_monitor` patrols and empty `replace_request` runs.
  if (!acquisitionSucceeded24h) {
    acquisitionSucceeded24h = recentFinishedRuns.some((item) => {
      const { kind, progress } = item.workflowRun;
      if (typeof progress?.obtained === "number" && progress.obtained > 0) {
        return true;
      }
      if (
        kind === "movie_init" ||
        kind === "type1_package_init" ||
        kind === "type2_init"
      ) {
        return obtainedSeasonKeys.has(`${item.title.id}:${item.seasonNumber}`);
      }
      return false;
    });
  }

  return {
    schemaVersion: PULSE_SCHEMA_VERSION,
    installId,
    day: formatUtcDay(now),
    appVersion,
    platform: resolvePulsePlatform(env),
    arch: resolvePulseArch(),
    funnel: {
      driveProviders,
      hasSearchConnector,
      hasLlmConfigured,
      hasSubtitleKey,
      libraryTitlesBucket: toLibraryTitlesBucket(obtainedTitleIds.size),
      trackedSeasonsBucket: toTrackedSeasonsBucket(activeTrackedSeriesSeasonIds.size),
      virtualEmbyEnabled: virtualEmby,
      remoteAccessMode: readRemoteAccessModeSideEffectFree(env),
      lanAuthEnabled,
      syncRole,
      playbackSucceeded24h,
      acquisitionSucceeded24h,
    },
    errors: getTodayDiagnosticErrors(now, env),
  };
}

export async function buildPulsePreview(options: {
  repo: WorkflowRepository;
  accountId?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}): Promise<{
  endpoint: string;
  persistedInstallId: boolean;
  optIn: boolean;
  envDisabled: boolean;
  payload: PulsePayloadV1;
}> {
  const { repo, accountId = DEFAULT_ACCOUNT_ID, env = process.env, now = new Date() } = options;
  const [{ optIn, envDisabled }, storedId, payload] = await Promise.all([
    getTelemetrySettingsView(repo, env),
    repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY),
    buildPulsePayload({ repo, accountId, env, now, preview: true }),
  ]);
  return {
    endpoint: PULSE_ENDPOINT_URL,
    persistedInstallId: isStoredInstallIdValid(storedId?.trim()),
    optIn,
    envDisabled,
    payload,
  };
}

export function computePulseSnapshotHash(payload: PulsePayloadV1): string {
  const snapshotMaterial = JSON.stringify({
    appVersion: payload.appVersion,
    platform: payload.platform,
    arch: payload.arch,
    funnel: payload.funnel,
    errors: payload.errors,
  });
  return createHash("sha256").update(snapshotMaterial, "utf8").digest("hex").slice(0, 16);
}

export type PulseFlushOutcome =
  | { status: "skipped_demo" }
  | { status: "skipped_hold" }
  | { status: "skipped_in_flight" }
  | { status: "skipped_not_due" }
  | { status: "disabled_by_env" }
  | { status: "opted_out" }
  | { status: "throttled_interval" }
  | { status: "throttled_daily_cap" }
  | { status: "unchanged_today" }
  | { status: "backed_off_24h" }
  | { status: "aborted_opted_out" }
  | { status: "sent"; payload: PulsePayloadV1 };

export interface RunPulseFlushOptions {
  repo?: WorkflowRepository;
  accountId?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: Date;
}

async function verifyActivePulseSession(
  repo: Pick<WorkflowRepository, "getSetting" | "deleteSetting">,
  env: NodeJS.ProcessEnv,
  expectedInstallId?: string,
): Promise<"active" | "opted_out" | "rotated"> {
  const state = getPulseState();
  if (isTelemetryEnvDisabled(env)) {
    state.optedIn = false;
    state.errors.clear();
    await repo.deleteSetting(TELEMETRY_OPT_IN_SETTING_KEY);
    await purgeTelemetryIdentityKeys(repo);
    return "opted_out";
  }

  const [currentOptIn, rawInstallId] = await Promise.all([
    repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY),
    repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY),
  ]);
  const currentInstallId = rawInstallId?.trim() ?? null;
  const stillOptedIn = currentOptIn === "1";
  const hasValidId = isStoredInstallIdValid(currentInstallId);

  if (!stillOptedIn || !hasValidId) {
    state.optedIn = false;
    state.errors.clear();
    if (stillOptedIn && !hasValidId) {
      await repo.deleteSetting(TELEMETRY_OPT_IN_SETTING_KEY);
    }
    await purgeTelemetryIdentityKeys(repo);
    return "opted_out";
  }

  if (expectedInstallId !== undefined && currentInstallId !== expectedInstallId) {
    // Concurrent OFF -> ON created a replacement installId: never delete it and never
    // attribute the stale flush's network call, throttle counters, or backoff to it.
    state.optedIn = true;
    state.nextFlushCheckAtMs = 0;
    return "rotated";
  }

  return "active";
}

async function persistErrorBackoffOrAbortIfOptedOut(
  repo: Pick<WorkflowRepository, "getSetting" | "setSetting" | "deleteSetting">,
  env: NodeJS.ProcessEnv,
  nowMs: number,
  expectedInstallId: string,
): Promise<{ status: "backed_off_24h" } | { status: "aborted_opted_out" }> {
  const sessionState = await verifyActivePulseSession(repo, env, expectedInstallId);
  if (sessionState !== "active") {
    return { status: "aborted_opted_out" };
  }
  const state = getPulseState();
  const untilMs = nowMs + PULSE_ERROR_BACKOFF_MS;
  await repo.setSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY, String(untilMs));
  state.nextFlushCheckAtMs = untilMs;
  return { status: "backed_off_24h" };
}

export async function runPulseFlushIfDue(
  options: RunPulseFlushOptions = {},
): Promise<PulseFlushOutcome> {
  const env = options.env ?? process.env;
  if (isDemoModeFromEnv(env)) {
    return { status: "skipped_demo" };
  }
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  if (isUpdateHoldActive(nowMs)) {
    return { status: "skipped_hold" };
  }

  const state = getPulseState();
  if (state.flushInFlight) {
    return { status: "skipped_in_flight" };
  }

  if (isTelemetryEnvDisabled(env)) {
    state.optedIn = false;
    state.errors.clear();
    if (!state.envCleanupDone) {
      state.envCleanupDone = true;
      try {
        const repo = options.repo ?? getWorkflowRepository();
        const [leftoverOptIn, leftoverId, leftoverBackoff] = await Promise.all([
          repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY),
          repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY),
          repo.getSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY),
        ]);
        if (leftoverOptIn === "1") {
          await repo.deleteSetting(TELEMETRY_OPT_IN_SETTING_KEY);
        }
        if (leftoverOptIn === "1" || leftoverId || leftoverBackoff) {
          await purgeTelemetryIdentityKeys(repo);
        }
      } catch {
        // Ignore DB transient errors during passive env cleanup.
      }
    }
    return { status: "disabled_by_env" };
  }

  if (state.nextFlushCheckAtMs > 0 && nowMs < state.nextFlushCheckAtMs) {
    return { status: "skipped_not_due" };
  }

  state.flushInFlight = true;
  try {
    const repo = options.repo ?? getWorkflowRepository();
    const optIn = (await repo.getSetting(TELEMETRY_OPT_IN_SETTING_KEY)) === "1";
    state.optedIn = optIn;
    state.checkedAtMs = nowMs;

    if (!optIn) {
      state.errors.clear();
      state.nextFlushCheckAtMs = nowMs + PULSE_SETTINGS_POLL_INTERVAL_MS;
      return { status: "opted_out" };
    }

    const today = formatUtcDay(now);
    const [
      initialInstallIdRaw,
      backoffUntilRaw,
      lastSentAtRaw,
      lastSentDay,
      lastSentHash,
      rawDailyCount,
    ] = await Promise.all([
      repo.getSetting(TELEMETRY_INSTALL_ID_SETTING_KEY),
      repo.getSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY),
      repo.getSetting(TELEMETRY_LAST_SENT_AT_SETTING_KEY),
      repo.getSetting(TELEMETRY_LAST_SENT_DAY_SETTING_KEY),
      repo.getSetting(TELEMETRY_LAST_SENT_HASH_SETTING_KEY),
      repo.getSetting(TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY),
    ]);

    const initialInstallId = initialInstallIdRaw?.trim() ?? null;
    if (!isStoredInstallIdValid(initialInstallId)) {
      await verifyActivePulseSession(repo, env);
      return { status: "aborted_opted_out" };
    }

    // Client Circuit Breaker #0: Durable 24h error backoff persisted across process restarts.
    const backoffUntilMs = backoffUntilRaw ? Number(backoffUntilRaw) : Number.NaN;
    if (Number.isFinite(backoffUntilMs) && backoffUntilMs > nowMs) {
      const effectiveBackoffUntilMs = Math.min(backoffUntilMs, nowMs + PULSE_ERROR_BACKOFF_MS);
      state.nextFlushCheckAtMs = effectiveBackoffUntilMs;
      return { status: "backed_off_24h" };
    }

    // Client Circuit Breaker #1: Minimum 6 hours between flushes.
    const lastSentAtMs = lastSentAtRaw ? Number(lastSentAtRaw) : Number.NaN;
    if (
      Number.isFinite(lastSentAtMs) &&
      lastSentAtMs > 0 &&
      lastSentAtMs <= nowMs &&
      nowMs - lastSentAtMs < PULSE_MIN_FLUSH_INTERVAL_MS
    ) {
      state.nextFlushCheckAtMs = lastSentAtMs + PULSE_MIN_FLUSH_INTERVAL_MS;
      return { status: "throttled_interval" };
    }

    // Client Circuit Breaker #2: Max 3 flushes per UTC day.
    const dailyCount =
      lastSentDay === today ? Math.max(0, Math.floor(Number(rawDailyCount) || 0)) : 0;
    if (lastSentDay === today && dailyCount >= PULSE_MAX_FLUSHES_PER_UTC_DAY) {
      const tomorrowMs = parseUtcDayEpochMs(addUtcDays(today, 1)) ?? nowMs + PULSE_MIN_FLUSH_INTERVAL_MS;
      state.nextFlushCheckAtMs = Math.max(nowMs + 60_000, tomorrowMs);
      return { status: "throttled_daily_cap" };
    }

    let payload: PulsePayloadV1;
    try {
      payload = await buildPulsePayload({
        repo,
        accountId: options.accountId ?? DEFAULT_ACCOUNT_ID,
        env,
        now,
        preview: false,
      });
    } catch (err) {
      if (err instanceof PulseOptedOutError) {
        await verifyActivePulseSession(repo, env, initialInstallId);
        return { status: "aborted_opted_out" };
      }
      throw err;
    }

    // Abort without purging if an OFF -> ON rotation replaced installId while assembling payload.
    if (payload.installId !== initialInstallId) {
      await verifyActivePulseSession(repo, env, initialInstallId);
      return { status: "aborted_opted_out" };
    }

    // Client Circuit Breaker #3: Skip sending if payload hash matches today's last sent snapshot.
    const snapshotHash = computePulseSnapshotHash(payload);
    if (lastSentDay === payload.day && lastSentHash === snapshotHash) {
      state.nextFlushCheckAtMs = nowMs + PULSE_SETTINGS_POLL_INTERVAL_MS;
      return { status: "unchanged_today" };
    }

    const bodyJson = JSON.stringify(payload);
    if (Buffer.byteLength(bodyJson, "utf8") > PULSE_MAX_BODY_BYTES) {
      return await persistErrorBackoffOrAbortIfOptedOut(repo, env, nowMs, payload.installId);
    }

    // Re-check opt-in AND exact session install_id right before outbound network call.
    if ((await verifyActivePulseSession(repo, env, payload.installId)) !== "active") {
      return { status: "aborted_opted_out" };
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchImpl(PULSE_ENDPOINT_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "mediary-scout-pulse/1",
        },
        body: bodyJson,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(PULSE_HTTP_TIMEOUT_MS),
      });
    } catch {
      // Client Circuit Breaker #4: Persist 24-hour backoff on ANY network error (only if same session still active).
      return await persistErrorBackoffOrAbortIfOptedOut(repo, env, nowMs, payload.installId);
    }

    if (!response.ok) {
      // Client Circuit Breaker #4: Persist 24-hour backoff on ANY 4xx / 5xx status (only if same session still active).
      return await persistErrorBackoffOrAbortIfOptedOut(repo, env, nowMs, payload.installId);
    }

    // Guard against post-flight opt-out or OFF -> ON session rotation before persisting throttle state.
    if ((await verifyActivePulseSession(repo, env, payload.installId)) !== "active") {
      return { status: "aborted_opted_out" };
    }

    await Promise.all([
      repo.setSetting(TELEMETRY_LAST_SENT_DAY_SETTING_KEY, payload.day),
      repo.setSetting(TELEMETRY_LAST_SENT_HASH_SETTING_KEY, snapshotHash),
      repo.setSetting(TELEMETRY_LAST_SENT_AT_SETTING_KEY, String(nowMs)),
      repo.setSetting(TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY, String(dailyCount + 1)),
      repo.deleteSetting(TELEMETRY_BACKOFF_UNTIL_SETTING_KEY),
    ]);
    state.nextFlushCheckAtMs = nowMs + PULSE_MIN_FLUSH_INTERVAL_MS;
    return { status: "sent", payload };
  } finally {
    state.flushInFlight = false;
  }
}
