export const PULSE_SCHEMA_VERSION = 1 as const;
export const PULSE_ENDPOINT_URL = "https://pulse.mediaryscout.app/v1/pulse";
export const PULSE_MAX_BODY_BYTES = 4096; // 4 KiB hard streaming body cap
export const PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID = "00000000-0000-4000-8000-000000000000";
export const PULSE_RETENTION_DAYS = 90;
export const PULSE_MAX_DRIVES = 10;
export const PULSE_MAX_ERRORS = 32;
export const PULSE_MAX_ERROR_COUNT = 10_000;
export const SUPPORT_BUNDLE_WORKFLOW_SAMPLE_LIMIT = 500 as const;

export const TELEMETRY_OPT_IN_SETTING_KEY = "telemetry_opt_in";
export const TELEMETRY_INSTALL_ID_SETTING_KEY = "telemetry_install_id";
export const TELEMETRY_LAST_SENT_DAY_SETTING_KEY = "telemetry_last_sent_day";
export const TELEMETRY_LAST_SENT_HASH_SETTING_KEY = "telemetry_last_sent_hash";
export const TELEMETRY_LAST_SENT_AT_SETTING_KEY = "telemetry_last_sent_at";
export const TELEMETRY_DAILY_SENT_COUNT_SETTING_KEY = "telemetry_daily_sent_count";
export const TELEMETRY_BACKOFF_UNTIL_SETTING_KEY = "telemetry_pulse_backoff_until";

export const PULSE_PLATFORMS = [
  "macos",
  "windows",
  "docker-pg",
  "docker-sqlite",
  "linux-other",
] as const;
export type PulsePlatform = (typeof PULSE_PLATFORMS)[number];

export const PULSE_ARCHES = ["arm64", "x64", "other"] as const;
export type PulseArch = (typeof PULSE_ARCHES)[number];

// Includes all 7 first-party drives from Day 1 (including concurrent PR #424 `pikpak`), sorted alphabetically.
export const PULSE_DRIVE_PROVIDERS = [
  "guangya",
  "pan115",
  "pan123",
  "pikpak",
  "quark",
  "tianyi",
  "uc",
] as const;
export type PulseDriveProvider = (typeof PULSE_DRIVE_PROVIDERS)[number];

export const PULSE_LIBRARY_BUCKETS = ["0", "1-5", "6-20", "21-100", "100+"] as const;
export type PulseLibraryTitlesBucket = (typeof PULSE_LIBRARY_BUCKETS)[number];

export const PULSE_SEASON_BUCKETS = ["0", "1-5", "6-20", "20+"] as const;
export type PulseTrackedSeasonsBucket = (typeof PULSE_SEASON_BUCKETS)[number];

export const PULSE_REMOTE_MODES = [
  "none",
  "tailscale",
  "opentunnel",
  "custom_proxy",
] as const;
export type PulseRemoteAccessMode = (typeof PULSE_REMOTE_MODES)[number];

export const PULSE_SYNC_ROLES = ["standalone", "host", "viewer"] as const;
export type PulseSyncRole = (typeof PULSE_SYNC_ROLES)[number];

export const PULSE_SUBSYSTEMS = [
  "drive_auth",
  "drive_transfer",
  "search_connector",
  "llm_agent",
  "playback",
  "virtual_emby",
  "subtitle",
  "tmdb_metadata",
  "sync",
  "remote_access",
  "updater",
  "worker_queue",
] as const;
export type PulseSubsystem = (typeof PULSE_SUBSYSTEMS)[number];

export const PULSE_ERROR_CODES = [
  "auth_expired",
  "rate_limited",
  "quota_exceeded",
  "timeout",
  "network_unreachable",
  "upstream_4xx",
  "upstream_5xx",
  "invalid_response",
  "not_found",
  "permission_denied",
  "conflict",
  "config_invalid",
  "storage_frozen",
  "internal_error",
] as const;
export type PulseErrorCode = (typeof PULSE_ERROR_CODES)[number];

export interface PulseFunnelV1 {
  driveProviders: PulseDriveProvider[];
  hasSearchConnector: boolean;
  hasLlmConfigured: boolean;
  hasSubtitleKey: boolean;
  libraryTitlesBucket: PulseLibraryTitlesBucket;
  trackedSeasonsBucket: PulseTrackedSeasonsBucket;
  virtualEmbyEnabled: boolean;
  remoteAccessMode: PulseRemoteAccessMode;
  lanAuthEnabled: boolean;
  syncRole: PulseSyncRole;
  playbackSucceeded24h: boolean;
  acquisitionSucceeded24h: boolean;
}

export interface PulseErrorEntryV1 {
  subsystem: PulseSubsystem;
  code: PulseErrorCode;
  count: number;
}

export interface PulsePayloadV1 {
  schemaVersion: 1;
  installId: string;
  day: string;
  appVersion: string;
  platform: PulsePlatform;
  arch: PulseArch;
  funnel: PulseFunnelV1;
  errors: PulseErrorEntryV1[];
}

export interface SanitizedSupportBundleV1 {
  bundleVersion: 1;
  generatedAt: string;
  telemetry: {
    optIn: boolean;
    envDisabled: boolean;
  };
  system: {
    appVersion: string;
    platform: PulsePlatform;
    arch: PulseArch;
    dbEngine: "postgres" | "sqlite";
    desktop: boolean;
    syncRole: PulseSyncRole;
    virtualEmbyEnabled: boolean;
    remoteAccessMode: PulseRemoteAccessMode;
    lanAuthEnabled: boolean;
  };
  drives: Array<{
    provider: PulseDriveProvider;
    source: "connected_storage" | "legacy_env";
    status: "active" | "frozen";
    frozenReasonCode: "auth_expired" | "other" | null;
    provisioned: boolean;
    spaceBucket: "unknown" | "ok" | "tight_85pct" | "full_100pct";
  }>;
  services: {
    llm: {
      configured: boolean;
      usingFreePreset: boolean;
      source: "db" | "env" | "synced" | "free-preset" | "unconfigured";
      hasConfigError: boolean;
    };
    prowlarr: {
      status: "configured" | "incomplete" | "unconfigured";
      fromEnv: boolean;
    };
    exaMcpEnabled: boolean;
    connectors: Array<{
      index: number;
      enabled: boolean;
      networkClass: "public" | "private" | "unknown";
      hasToken: boolean;
      mediaChannels: string[];
      subtitlesCapability: "none" | "text-v1";
      probeStatus: "ok" | "degraded" | "fault" | "untested";
      searchStatus: "ok" | "degraded" | "fault" | "untested";
      subtitleStatus: "ok" | "degraded" | "fault" | "untested";
    }>;
    subtitles: {
      assrtConfigured: boolean;
      subdlConfigured: boolean;
    };
  };
  workflowsLast7d: {
    windowDays: 7;
    sampleLimit: 500;
    truncated: boolean;
    activeCount: number;
    countsByKindAndStatus: Array<{
      kind:
        | "type1_package_init"
        | "type2_init"
        | "type3_monitor"
        | "movie_init"
        | "replace_request";
      status:
        | "queued"
        | "running"
        | "succeeded"
        | "failed"
        | "partial"
        | "no_coverage"
        | "reserved";
      count: number;
    }>;
    todayDiagnosticErrors: PulseErrorEntryV1[];
  };
  updater:
    | { mode: "desktop" }
    | {
        mode: "self_host";
        updaterInstalled: boolean;
        phase: string;
        pendingRestore: boolean;
        needsManualRecovery: boolean;
        servingUnknown: boolean;
        finishedAt: string | null;
        autoUpdateEnabled: boolean;
        autoUpdatePaused: boolean;
      };
}

export const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const UTC_DAY_RE = /^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const APP_VERSION_RE =
  /^(?:v20\d{2}\.(?:0[1-9]|1[0-2])\.(?:0[1-9]|[12]\d|3[01])(?:\.[1-9]\d*)?|20\d{2}\.\d{3,4}\.\d{1,3}|(?:git|sha)-[0-9a-f]{7,12}|dev|unknown)$/;

const PLATFORM_SET = new Set<string>(PULSE_PLATFORMS);
const ARCH_SET = new Set<string>(PULSE_ARCHES);
const DRIVE_PROVIDER_SET = new Set<string>(PULSE_DRIVE_PROVIDERS);
const LIBRARY_BUCKET_SET = new Set<string>(PULSE_LIBRARY_BUCKETS);
const SEASON_BUCKET_SET = new Set<string>(PULSE_SEASON_BUCKETS);
const REMOTE_MODE_SET = new Set<string>(PULSE_REMOTE_MODES);
const SYNC_ROLE_SET = new Set<string>(PULSE_SYNC_ROLES);
const SUBSYSTEM_SET = new Set<string>(PULSE_SUBSYSTEMS);
const ERROR_CODE_SET = new Set<string>(PULSE_ERROR_CODES);

export function isPulseDriveProvider(value: string): value is PulseDriveProvider {
  return DRIVE_PROVIDER_SET.has(value);
}

export function isPulseSubsystem(value: string): value is PulseSubsystem {
  return SUBSYSTEM_SET.has(value);
}

export function isPulseErrorCode(value: string): value is PulseErrorCode {
  return ERROR_CODE_SET.has(value);
}

const TOP_LEVEL_KEYS = [
  "schemaVersion",
  "installId",
  "day",
  "appVersion",
  "platform",
  "arch",
  "funnel",
  "errors",
] as const;

const FUNNEL_KEYS = [
  "driveProviders",
  "hasSearchConnector",
  "hasLlmConfigured",
  "hasSubtitleKey",
  "libraryTitlesBucket",
  "trackedSeasonsBucket",
  "virtualEmbyEnabled",
  "remoteAccessMode",
  "lanAuthEnabled",
  "syncRole",
  "playbackSucceeded24h",
  "acquisitionSucceeded24h",
] as const;

const ERROR_ENTRY_KEYS = ["subsystem", "code", "count"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(obj: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== expected.length) return false;
  for (const k of expected) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
  }
  return true;
}

export function parseUtcDayEpochMs(day: string): number | null {
  if (!UTC_DAY_RE.test(day)) return null;
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const epochMs = Date.UTC(year, month - 1, date);
  const check = new Date(epochMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== date
  ) {
    return null;
  }
  return epochMs;
}

export function formatUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addUtcDays(day: string, deltaDays: number): string {
  const baseMs = parseUtcDayEpochMs(day);
  if (baseMs === null) {
    throw new Error(`Invalid UTC day: ${day}`);
  }
  return formatUtcDay(new Date(baseMs + deltaDays * 86_400_000));
}

export type PulseValidationResult =
  | { ok: true; payload: PulsePayloadV1 }
  | { ok: false; reason: string };

export function validatePulsePayload(
  input: unknown,
  options?: { allowPreviewPlaceholder?: boolean; referenceNow?: Date },
): PulseValidationResult {
  if (!isPlainObject(input)) {
    return { ok: false, reason: "payload_not_object" };
  }
  if (!hasExactKeys(input, TOP_LEVEL_KEYS)) {
    return { ok: false, reason: "unexpected_or_missing_top_level_keys" };
  }
  if (input.schemaVersion !== PULSE_SCHEMA_VERSION) {
    return { ok: false, reason: "unsupported_schema_version" };
  }

  const installId = input.installId;
  if (typeof installId !== "string") {
    return { ok: false, reason: "invalid_install_id" };
  }
  const isPlaceholder = installId === PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID;
  if (isPlaceholder) {
    if (!options?.allowPreviewPlaceholder) {
      return { ok: false, reason: "placeholder_install_id_rejected" };
    }
  } else if (!UUID_V4_RE.test(installId)) {
    return { ok: false, reason: "invalid_install_id" };
  }

  const day = input.day;
  if (typeof day !== "string") {
    return { ok: false, reason: "invalid_day" };
  }
  const dayEpochMs = parseUtcDayEpochMs(day);
  if (dayEpochMs === null) {
    return { ok: false, reason: "invalid_day" };
  }
  if (options?.referenceNow) {
    const serverTodayEpochMs = parseUtcDayEpochMs(formatUtcDay(options.referenceNow));
    if (
      serverTodayEpochMs === null ||
      Math.abs(dayEpochMs - serverTodayEpochMs) > 86_400_000
    ) {
      return { ok: false, reason: "day_outside_allowed_window" };
    }
  }

  const appVersion = input.appVersion;
  if (
    typeof appVersion !== "string" ||
    appVersion.length < 1 ||
    appVersion.length > 32 ||
    !APP_VERSION_RE.test(appVersion)
  ) {
    return { ok: false, reason: "invalid_app_version" };
  }
  if (parseReleaseDateInAppVersionIsInvalid(appVersion)) {
    return { ok: false, reason: "invalid_app_version" };
  }

  const platform = input.platform;
  if (typeof platform !== "string" || !PLATFORM_SET.has(platform)) {
    return { ok: false, reason: "invalid_platform" };
  }

  const arch = input.arch;
  if (typeof arch !== "string" || !ARCH_SET.has(arch)) {
    return { ok: false, reason: "invalid_arch" };
  }

  const funnel = input.funnel;
  if (!isPlainObject(funnel) || !hasExactKeys(funnel, FUNNEL_KEYS)) {
    return { ok: false, reason: "invalid_funnel_keys" };
  }

  const rawDrives = funnel.driveProviders;
  if (!Array.isArray(rawDrives) || rawDrives.length > PULSE_MAX_DRIVES) {
    return { ok: false, reason: "invalid_drive_providers" };
  }
  const driveProviders: PulseDriveProvider[] = [];
  let prevDrive = "";
  for (const item of rawDrives) {
    if (typeof item !== "string" || !DRIVE_PROVIDER_SET.has(item)) {
      return { ok: false, reason: "invalid_drive_provider_item" };
    }
    if (prevDrive !== "" && item <= prevDrive) {
      return { ok: false, reason: "drive_providers_not_sorted_unique" };
    }
    prevDrive = item;
    driveProviders.push(item as PulseDriveProvider);
  }

  if (
    typeof funnel.hasSearchConnector !== "boolean" ||
    typeof funnel.hasLlmConfigured !== "boolean" ||
    typeof funnel.hasSubtitleKey !== "boolean" ||
    typeof funnel.virtualEmbyEnabled !== "boolean" ||
    typeof funnel.lanAuthEnabled !== "boolean" ||
    typeof funnel.playbackSucceeded24h !== "boolean" ||
    typeof funnel.acquisitionSucceeded24h !== "boolean"
  ) {
    return { ok: false, reason: "invalid_funnel_boolean" };
  }

  if (
    typeof funnel.libraryTitlesBucket !== "string" ||
    !LIBRARY_BUCKET_SET.has(funnel.libraryTitlesBucket)
  ) {
    return { ok: false, reason: "invalid_library_titles_bucket" };
  }

  if (
    typeof funnel.trackedSeasonsBucket !== "string" ||
    !SEASON_BUCKET_SET.has(funnel.trackedSeasonsBucket)
  ) {
    return { ok: false, reason: "invalid_tracked_seasons_bucket" };
  }

  if (
    typeof funnel.remoteAccessMode !== "string" ||
    !REMOTE_MODE_SET.has(funnel.remoteAccessMode)
  ) {
    return { ok: false, reason: "invalid_remote_access_mode" };
  }

  if (typeof funnel.syncRole !== "string" || !SYNC_ROLE_SET.has(funnel.syncRole)) {
    return { ok: false, reason: "invalid_sync_role" };
  }

  const rawErrors = input.errors;
  if (!Array.isArray(rawErrors) || rawErrors.length > PULSE_MAX_ERRORS) {
    return { ok: false, reason: "invalid_errors_list" };
  }
  const errors: PulseErrorEntryV1[] = [];
  let prevErrorKey = "";
  for (const entry of rawErrors) {
    if (!isPlainObject(entry) || !hasExactKeys(entry, ERROR_ENTRY_KEYS)) {
      return { ok: false, reason: "invalid_error_entry_keys" };
    }
    const { subsystem, code, count } = entry;
    if (typeof subsystem !== "string" || !SUBSYSTEM_SET.has(subsystem)) {
      return { ok: false, reason: "invalid_error_subsystem" };
    }
    if (typeof code !== "string" || !ERROR_CODE_SET.has(code)) {
      return { ok: false, reason: "invalid_error_code" };
    }
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > PULSE_MAX_ERROR_COUNT
    ) {
      return { ok: false, reason: "invalid_error_count" };
    }
    const pairKey = `${subsystem}\u0000${code}`;
    if (prevErrorKey !== "" && pairKey <= prevErrorKey) {
      return { ok: false, reason: "errors_not_sorted_unique" };
    }
    prevErrorKey = pairKey;
    errors.push({
      subsystem: subsystem as PulseSubsystem,
      code: code as PulseErrorCode,
      count,
    });
  }

  return {
    ok: true,
    payload: {
      schemaVersion: PULSE_SCHEMA_VERSION,
      installId,
      day,
      appVersion,
      platform: platform as PulsePlatform,
      arch: arch as PulseArch,
      funnel: {
        driveProviders,
        hasSearchConnector: funnel.hasSearchConnector,
        hasLlmConfigured: funnel.hasLlmConfigured,
        hasSubtitleKey: funnel.hasSubtitleKey,
        libraryTitlesBucket: funnel.libraryTitlesBucket as PulseLibraryTitlesBucket,
        trackedSeasonsBucket: funnel.trackedSeasonsBucket as PulseTrackedSeasonsBucket,
        virtualEmbyEnabled: funnel.virtualEmbyEnabled,
        remoteAccessMode: funnel.remoteAccessMode as PulseRemoteAccessMode,
        lanAuthEnabled: funnel.lanAuthEnabled,
        syncRole: funnel.syncRole as PulseSyncRole,
        playbackSucceeded24h: funnel.playbackSucceeded24h,
        acquisitionSucceeded24h: funnel.acquisitionSucceeded24h,
      },
      errors,
    },
  };
}

export function isValidAppVersion(appVersion: string): boolean {
  if (appVersion.length < 1 || appVersion.length > 32 || !APP_VERSION_RE.test(appVersion)) {
    return false;
  }
  return !parseReleaseDateInAppVersionIsInvalid(appVersion);
}

function parseReleaseDateInAppVersionIsInvalid(appVersion: string): boolean {
  if (!appVersion.startsWith("v20")) return false;
  const datePart = appVersion.slice(1, 11).replaceAll(".", "-");
  return parseUtcDayEpochMs(datePart) === null;
}

export function canonicalizePulsePayload(payload: PulsePayloadV1): string {
  return JSON.stringify({
    schemaVersion: payload.schemaVersion,
    installId: payload.installId,
    day: payload.day,
    appVersion: payload.appVersion,
    platform: payload.platform,
    arch: payload.arch,
    funnel: {
      driveProviders: payload.funnel.driveProviders,
      hasSearchConnector: payload.funnel.hasSearchConnector,
      hasLlmConfigured: payload.funnel.hasLlmConfigured,
      hasSubtitleKey: payload.funnel.hasSubtitleKey,
      libraryTitlesBucket: payload.funnel.libraryTitlesBucket,
      trackedSeasonsBucket: payload.funnel.trackedSeasonsBucket,
      virtualEmbyEnabled: payload.funnel.virtualEmbyEnabled,
      remoteAccessMode: payload.funnel.remoteAccessMode,
      lanAuthEnabled: payload.funnel.lanAuthEnabled,
      syncRole: payload.funnel.syncRole,
      playbackSucceeded24h: payload.funnel.playbackSucceeded24h,
      acquisitionSucceeded24h: payload.funnel.acquisitionSucceeded24h,
    },
    errors: payload.errors.map((e) => ({
      subsystem: e.subsystem,
      code: e.code,
      count: e.count,
    })),
  });
}
