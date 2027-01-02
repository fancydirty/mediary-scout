import { isRemoteRequest, browserScope, singleCookie, REMOTE_INGRESS_HEADER, REMEMBER_SECONDS, TEMPORARY_SESSION_SECONDS, type BrowserScope } from "./request-boundary";
import { DAILY_SWEEP_TIMES_SETTING_KEY, PATROL_CONCURRENCY_SETTING_KEY } from "@media-track/workflow";
export { DAILY_SWEEP_TIMES_SETTING_KEY, PATROL_CONCURRENCY_SETTING_KEY };
import { DEFAULT_DAILY_SWEEP_TIME, HHMM_RE } from "./daily-sweep";
export { DEFAULT_DAILY_SWEEP_TIME };
import { deviceKey } from "./remote-identity";
import { verifiedTailnet } from "./tailnet-media";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolveIsDesktop } from "./playback-mode";
import type { LanguageModel } from "ai";
import { isAgentMemoryEnabled } from "./agent-memory-server";
import { createPinnedEndpointFetch, cueEndpointScope, sameLlmOrigin } from "./llm-endpoint-guard";
import { activeModelRef, echoesCredential, sensitiveModelId, detectLlmProviderPreset, readModelStatus, sameLlmEndpoint, type ModelCenterView, type ModelRole } from "./llm-providers";
import { resolveCenterRoute, type ResolvedAgentModel } from "./llm-routing";
import { LLM_API_KEY_SETTING_KEY, LLM_BASE_URL_SETTING_KEY, LLM_MODEL_ID_SETTING_KEY,
  LLM_KILO_KEY_BINDING_SETTING_KEY, kiloKeyBinding } from "./llm-model-center";
import { cache } from "react";
import {
  checkLoginAllowed,
  recordLoginFailure,
  recordLoginSuccess,
  normalizeThrottleKey,
} from "./login-throttle";
import {
  NO_SEARCH_SOURCE_MESSAGE,
  discoveryChannelsForStorageBrand,
  queryExclusion,
  resolveWorkflowSearchAdapter,
  createProtectedPan115CookieStorageExecutorFromEnv,
  createBootstrapPan115CookieStorageExecutor,
  createJevJudge,
  DEFAULT_JEV_BASE_URL,
  type JevJudge,
  createTmdbMetadataProvider,
  TMDB_DIRECT_BASE_URL,
  TmdbEnrichmentCoordinator,
  LocalTmdbImageCache,
  resolveLocalImageCacheMaxBytes,
  resolveLocalImageCacheRootDir,
  warmLibraryTmdbEnrichment,
  backfillTrackedTitleGenres,
  DEFAULT_WARM_PASS_BUDGET_MS,
  type TmdbAccess,
  type TmdbEnrichmentTarget,
  type ConnectedStorage,
  episodeCode,
  ExaResourceProvider,
  FakeResourceProvider,
  FakeStorageExecutor,
  FINISHED_RUN_RETENTION_MS,
  createAgentModel,
  createAgentModelFromEnv,
  resolveAgentModelEnvApiKey,
  createStubAcquisitionModel,
  FREE_LLM_PRESET,
  MUSE_PROACTIVE_SETTING_KEY,
  buildTitleIntentNoteSettingKey,
  cleanSelectionPreferenceForPrompt,
  composeSelectionPreferenceWithTitleNote,
  evaluateProactiveNotificationPolicy,
  isFreeLlmPreset,
  isBlankEnvValue,
  normalizeDiscoveryBaseUrl,
  isUrgentAccountActionNotice,
  sanitizeLlmApiKey,
  llmConfigError,
  matchesProactiveMutedKeyword,
  parseProactivePolicy,
  parseTitleIntentNoteSetting,
  resolveRuntimeSelectionPreference,
  formatDailyDigestPushText,
  scheduledDigestItems,
  getTrackedSeasonStatusView,
  importForeignWorkAsMovie,
  assertWorkflowAgentAdapterPolicy,
  prepareMovieTarget,
  prepareSeriesTarget,
  prepareTrackingTarget,
  queueMovieAcquisition,
  queueCopyRepair,
  queueSeriesInitialization,
  queueTrackingInitialization,
  reserveMovie,
  enqueueUrgentReplaceRequests,
  queueReplaceRequest,
  type UserMessageScope,
  userMessageDrive,
  runQueuedMovieAcquisition,
  runQueuedReplaceRequest,
  runQueuedStagingRecovery,
  runQueuedSeriesInitialization,
  runQueuedType2Workflow,
  resolveDriveSourceLabels,
  runScheduledType3Monitoring,
  sweepOrphanStagingDirs,
  sendPushNotifications,
  extractLandedMediaEvents,
  refreshConfiguredMediaServers,
  createPostgresWorkflowRepositorySync,
  MigrationSnapshotError,
  createSqliteWorkflowRepository,
  migrateLegacyCookieToDefaultAccount,
  resolveStorageBinding,
  provisionCategoryDirs,
  parsePan115Uid,
  createExecutorForBrand,
  guardedManualGet,
  getStorageBrand,
  isRegisteredStorageProvider,
  shortDriveLabel,
  planLibraryCleanup,
  executeLibraryCleanup,
  deleteLocalSubtitleFileAndRecord,
  type LibraryCleanupDrive,
  type LibraryCleanupDriveResult,
  type LibraryCleanupPlan,
  type LibraryCleanupTarget,
  parseCloudDriveUid,
  parseTianyiUid,
  UC_PROFILE,
  parsePan123Uid,
  generateGuangYaDeviceId,
  GuangYaClient,
  type GuangYaRotation,
  PikPakClient,
  type PikPakRotation,
  type PikPakTokens,
  parsePikPakUid,
  isRunOrItsSeasonRecord,
  type QueueClaimOptions,
  type ResolveAccountWorkerContext,
  hashPassword,
  verifyPassword,
  signSession,
  verifySession,
  isSessionExpired,
  generateSessionId,
  LAN_AUTH_SETTING_KEY,
  type BrowserAccessChange,
  DEFAULT_ACCOUNT_ID,
  pickWorkspaceStorageId,
  resolveQueueStorageChoice,
  resolveWorkspaceFromParam,
  DRIVE_ORDER_SETTING_KEY,
  DRIVE_SPACE_CACHE_TTL_MS,
  sortDrivesByOrder,
  type AcquisitionDriveContext,
  type DriveSpaceCacheEntry,
  type DriveSpaceInfo,
  type WorkflowScope,
  type MediaSearchCandidate,
  type MediaTitle,
  type MediaType,
  type NotificationEvent,
  PUSH_RECEIPT_MAX_BYTES,
  type ResourceProvider,
  type DiscoveryMediaChannel,
  type SubtitleProviderConfig,
  type ReplacementAcquisitionGuard,
  type SeasonMetadataSync,
  type StagingJanitorDrive,
  type StorageExecutor,
  type TianyiSession,
  type TianyiQrSession,
  type TrackedSeason,
  type TrackedSeasonStatusView,
  type VerifiedFile,
  type WorkflowRepository,
  type WorkflowRun,
} from "@media-track/workflow";
import { isKiloPresetGateway, normalizeKiloModelId } from "@media-track/workflow/model-gate-shared";
import {
  getOrCreateSubtitleTicketSecret,
  installedCapabilities,
  listConnectorsForUi,
  loadEnabledConnectorsWithSecrets,
  missingSourceKey,
  readConnectorBindings,
} from "./connector-registry";
import { discoverySources, mediaProvider, subtitleOptions } from "./discovery-sources";
import { findDemoCandidateById, findDemoCandidateByTmdbId } from "./demo-candidates";
import { seedDemoWorkflowRepository } from "./demo-workflow";
import { isDemoMode } from "./demo-mode";
import { isUpdateHoldActive, whileInFlight } from "./update-hold";
import { classifyDiagnosticErrorCode, recordDiagnosticError } from "./diagnostics/pulse-state";
import { getCinemaSchedule, completeCinemaSchedule, type CinemaSchedule, canCurrentDeviceRunScheduledPatrol, canStartMediarySyncWorkflowRun, canStartMediarySyncWorkflowRunUnderLock,
  isMediarySyncAcquisitionHeldByPeer, isMediarySyncFollower, isMediarySyncQuarantined,
  PATROL_LEASE_TTL_MS, routeMediarySyncAcquisition, runMediarySyncNow, tryRefreshDriveCredentialFromSyncBeforeFreeze,
  withMediarySyncAccountLock } from "./sync";
import { isRemoteAcquisitionReceipt, type AcquisitionUnavailableCode, type LocalAcquisitionResult, type RemoteAcquisitionReceipt } from "./sync/acquisition-router";
import { msgLogicalKey, normalizeEpisodeTags, type AcquireTicketPayload } from "@media-track/workflow/sync";
import { DriveLoginMismatch, settingsDriveId } from "./settings-drive";
import { canManageCinema, canRefreshCinemaDrive, CINEMA_MANAGED_MESSAGE, readCinemaModel } from "./sync/access";
import { managedFor, subtitleRoot, wakeProgressSync } from "./sync/v2-access";
import { createProfile, guardedStorage } from "./sync/v2-runtime";
import { LEGACY_DISCOVERY_CONFIG_KEYS, PrimaryVaultError } from "./sync/primary-vault";
import { credentialEpoch, credentialMode, DRIVE_MODES_KEY, driveStorageIdForBinding, hasUsableCredential, objectValue, portableDriveKey, type DriveModes } from "./sync/drive-policy";
import { DEFAULT_AUTO_UPDATE_TIME, isAutoUpdateTime, shouldAutoUpdate } from "./auto-update-schedule";

/** Checked by the workflow package right before each claim or patrol reservation, not
 *  only at entry: the updater can take the hold while a tick is still setting up. */
const mayStartRun = () => !isUpdateHoldActive(Date.now());

/** True while the updater holds new work before a container swap. Lets server actions
 *  (e.g. importForeignWorkAction) refuse upfront without importing update-hold directly. */
export function isUpdateInProgress(): boolean {
  return isUpdateHoldActive(Date.now());
}

export type CandidateTrackingRequestResult = LocalTrackingRequestResult | RemoteAcquisitionReceipt;
type LocalTrackingRequestResult =
  | {
      status: "queued" | "already_running" | "already_tracked";
      workflowRunId: string | null;
      trackedSeasonId: string;
    }
  | {
      status: "unsupported";
      message: string;
      code?: DiscoveryEligibilityFailureCode | AcquisitionUnavailableCode | "llm_not_configured";
    };

let repository: WorkflowRepository | null = null;
let demoSeedPromise: Promise<void> | null = null;
let fakeResourceProvider: ResourceProvider | null = null;
let fakeStorageExecutor: StorageExecutor | null = null;
/** The Postgres connection string for durable dev/prod state. SQLite has been
 *  retired — dev runs on OrbStack Postgres. */
export function postgresConnectionString(): string {
  const url = process.env.MEDIA_TRACK_POSTGRES_URL?.trim();
  if (!url) {
    throw new Error("MEDIA_TRACK_POSTGRES_URL is required (the SQLite dev DB has been retired)");
  }
  return url;
}

export function getWorkflowRepository(): WorkflowRepository {
  if (!repository) {
    // Desktop build: a MEDIA_TRACK_SQLITE_PATH selects the bundled SQLite repo so
    // the app runs with no Postgres. Checked BEFORE postgresConnectionString(),
    // which throws when MEDIA_TRACK_POSTGRES_URL is unset. Container/prod is
    // unchanged: without the SQLite path, it still resolves the Postgres repo.
    const sqlitePath = process.env.MEDIA_TRACK_SQLITE_PATH?.trim();
    repository = sqlitePath
      ? createProfile(() => createSqliteWorkflowRepository({ path: sqlitePath }), sqlitePath)
      : createProfile(() => createPostgresWorkflowRepositorySync({ connectionString: postgresConnectionString() }),
        undefined, postgresConnectionString());
  }
  return repository;
}

type BrowserLogin = BrowserScope & { remoteDevice: string; remember: boolean };

/** Authenticate the single default account and start a session. */
export async function loginAccount(
  username: string,
  password: string,
  throttleKey?: string,
  browser?: BrowserLogin,
): Promise<{ ok: true; accountId: string; signedCookie: string; expiresAt: string } | { ok: false; error: string }> {
  const verified = await verifyLoginPassword(password, throttleKey);
  if (!verified.ok) return verified;
  const { session, signedCookie } = await prepareBrowserSession(browser);
  const issued = await getWorkflowRepository().createSession(session, verified.hash);
  if (!issued) return { ok: false, error: "访问密码已改变，请重新登录。" };
  // A failed insert must never reset the login backoff.
  recordLoginSuccess(verified.key);
  return { ok: true, accountId: session.accountId, signedCookie, expiresAt: session.expiresAt };
}

/** Password management and login share the same failure counter. */
export async function verifyLoginPassword(password: string, throttleKey?: string) {
  // 无显式 throttleKey 时（库级调用，无请求上下文）退化为仅按身份。
  // 单用户模式忽略用户名（永远是 acct_default），故身份用常量——否则换个
  // 用户名就换一个桶，限流可被直接绕过。
  // 多用户不做 toLowerCase()：账号查询是精确匹配，折叠大小写会让不同账号共用一个桶。
  // 一律过 normalizeThrottleKey()——显式传入的 key 也必须有界，否则调用方
  // 传超长键就能撑大内存。
  const key = normalizeThrottleKey(throttleKey ?? DEFAULT_ACCOUNT_ID);
  const now = Date.now();
  const verdict = checkLoginAllowed(key, now);
  if (!verdict.allowed) {
    return { ok: false, error: `尝试过于频繁，请 ${verdict.retryAfterSec} 秒后再试。` } as const;
  }
  // 账号缺失时也要走完整验密，否则耗时差异会泄露账号是否存在
  // （空 hash 会在 verifyPassword 的格式校验处提前 return，所以必须给一个真格式的 hash）。
  const DUMMY_HASH =
    "scrypt:a2448ef076990b889ef0540720bccce2:4fdc41afebb4560f4a638b4225d8325904894d18d2df1c7a95c50a65c141b926dc252e99b63e681e15e2d6e008acc845b02c9a2fc99a4888749226ab262c6978";

  // 单用户模式：只认 acct_default（「只输密码」，用户名忽略），且必须已设密码。
  const repo = getWorkflowRepository();
  const account = await repo.getAccountById(DEFAULT_ACCOUNT_ID);

  const hash = account?.passwordHash || DUMMY_HASH;
  const valid = await verifyPassword(password, hash);
  if (!account || !valid || account.passwordHash.length === 0) {
    recordLoginFailure(key, now);
    return {
      ok: false as const,
      error: "密码不正确。",
    };
  }
  return { ok: true, hash, key } as const;
}

async function prepareBrowserSession(browser?: BrowserLogin) {
  const id = generateSessionId();
  const signedCookie = signSession(id, await getSessionSecret());
  const createdAt = Date.now();
  const expiresAt = new Date(createdAt + (browser?.remember ? REMEMBER_SECONDS : TEMPORARY_SESSION_SECONDS) * 1000).toISOString();
  const session = {
    id, accountId: DEFAULT_ACCOUNT_ID, createdAt: new Date(createdAt).toISOString(), expiresAt,
    ...(browser && { remoteDevice: browser.remoteDevice, remoteEntry: browser.remoteEntry, remoteOrigin: browser.remoteOrigin }),
  };
  return { session, signedCookie };
}

export async function logoutSession(
  signedCookie: string | undefined,
  scope?: BrowserScope,
  expectedSessionKey?: string,
): Promise<"logged_out" | "mismatch"> {
  if (!signedCookie) return "logged_out";
  const id = verifySession(signedCookie, await getSessionSecret());
  if (!id) return "logged_out";
  if (expectedSessionKey !== undefined && deviceKey(id) !== expectedSessionKey) {
    return "mismatch";
  }
  const repo = getWorkflowRepository();
  const row = await repo.getSession(id);
  if (row && row.accountId === DEFAULT_ACCOUNT_ID && row.remoteEntry === scope?.remoteEntry &&
      row.remoteOrigin === scope?.remoteOrigin) await repo.deleteSession(id);
  return "logged_out";
}

/**
 * 单用户模式的登录密码状态。
 *
 * 三态而非布尔：`"unknown"` 表示**读不出来**（DB 抖动、连接池耗尽、故障切换），
 * 它和「没设密码」是完全不同的两件事。若把二者合并，一次数据库抖动就会让
 * 访客直接拿到站主身份。门禁开启时读取失败必须拒绝访问。
 */
export type LoginPasswordState = boolean | "unknown";

export async function hasLoginPassword(): Promise<LoginPasswordState> {
  try {
    const acct = await getWorkflowRepository().getAccountById(DEFAULT_ACCOUNT_ID);
    return Boolean(acct && acct.passwordHash.length > 0);
  } catch {
    return "unknown";
  }
}

export async function lanAuthRequired(passwordSet?: LoginPasswordState): Promise<boolean> {
  if (resolveIsDesktop() || passwordSet === false) return false;
  if (process.env.MEDIA_TRACK_REQUIRE_LAN_AUTH?.trim() !== "1" &&
      await getWorkflowRepository().getSetting(LAN_AUTH_SETTING_KEY) !== "1") return false;
  const state = passwordSet ?? await hasLoginPassword();
  if (state === "unknown") throw new Error("Cannot verify LAN access");
  return state;
}

async function updateBrowserAccess(change: BrowserAccessChange, browser?: BrowserLogin) {
  const replacement = browser && await prepareBrowserSession(browser);
  const saved = await getWorkflowRepository().updateBrowserAccess(DEFAULT_ACCOUNT_ID, {
    ...change, ...(replacement && { replacement: replacement.session }),
  });
  if (!saved) return { ok: false, error: "访问密码已改变，请刷新后重试。" } as const;
  return { ok: true, ...(replacement && { signedCookie: replacement.signedCookie, expiresAt: replacement.session.expiresAt }) } as const;
}

export async function setSingleUserPassword(newPassword: string, expectedHash?: string, browser?: BrowserLogin) {
  if (newPassword.length < 6) return { ok: false, error: "密码至少 6 位。" } as const;
  return updateBrowserAccess({
    passwordHash: await hashPassword(newPassword), ...(expectedHash !== undefined && { expectedHash }),
  }, browser);
}

export function setLanAuth(requireLanAuth: boolean, expectedHash: string, browser?: BrowserLogin) {
  return updateBrowserAccess({ requireLanAuth, expectedHash }, browser);
}

/** 清除后公网拒绝新会话。 */
export async function clearSingleUserPassword(expectedHash: string) {
  return getWorkflowRepository().updateBrowserAccess(DEFAULT_ACCOUNT_ID, { passwordHash: "", expectedHash });
}

/** Whether `accountId` holds owner privileges (implicit true in single-user mode,
 *  DB `isOwner` check in multi-user mode; unauthenticated sentinel is always false). */
export async function isAccountOwner(
  accountId: string,
  repo?: Pick<WorkflowRepository, "getAccountById">,
): Promise<boolean> {
  if (!accountId || accountId === UNAUTHENTICATED_ACCOUNT_ID) return false;
  void repo;
  return true;
}

/** Whether the mt_session cookie should carry the Secure flag.
 *  MEDIA_TRACK_COOKIE_SECURE=0 → false (force off, HTTP-only operators).
 *  MEDIA_TRACK_COOKIE_SECURE=1 → true (force on, enforce HTTPS-only).
 *  Unset → AUTO from the client-facing request scheme: Secure over HTTPS, NOT over
 *  plain HTTP. This is the #60 fix — keying off NODE_ENV (which the Docker image
 *  hard-sets to "production") marked the cookie Secure even on a plain-HTTP LAN/FRP
 *  origin, so the browser never sent it back and login bounced. A reverse proxy /
 *  Cloudflare Tunnel terminates TLS and forwards `x-forwarded-proto`; trust its
 *  first (client-facing) hop, else fall back to the request's own protocol. */
export function isCookieSecure(request: {
  headers: { get(name: string): string | null };
  nextUrl?: { protocol?: string };
}): boolean {
  if (request.headers.get(REMOTE_INGRESS_HEADER) !== null || request.headers.get("cf-ray") !== null ||
      request.headers.get("cf-connecting-ip") !== null || request.headers.get("cdn-loop") !== null) return true;
  const explicit = process.env.MEDIA_TRACK_COOKIE_SECURE?.trim();
  if (explicit === "0") return false;
  if (explicit === "1") return true;
  // Scheme spelling varies by proxy/framework: x-forwarded-proto is usually "https"
  // but some send "https:"; nextUrl.protocol is usually "https:" but could be "https".
  // Normalize (lowercase, trim, strip trailing colon) so neither form drops Secure.
  const normalizeScheme = (raw: string) => raw.trim().toLowerCase().replace(/:$/, "");
  const forwarded = request.headers.get("x-forwarded-proto");
  if (forwarded) {
    return normalizeScheme(forwarded.split(",")[0]!) === "https";
  }
  return normalizeScheme(request.nextUrl?.protocol ?? "") === "https";
}

/** Brand-agnostic custom media-library directory NAMES, read from env and applied
 *  to every drive's connect-time provisioning (115 / 夸克 / 光鸭 all funnel through
 *  provisionCategoryDirs). Names only — never CIDs, and a blank value is omitted so
 *  it falls back to the brand default downstream. The root therefore can never
 *  collapse to the account root, so a drive's write scope stays bounded to its own
 *  container. Read at connect time: changing a name only affects newly-connected drives. */
export function customDirNamesFromEnv(env: NodeJS.ProcessEnv): {
  rootName?: string;
  moviesName?: string;
  tvName?: string;
  animeName?: string;
} {
  const opts: { rootName?: string; moviesName?: string; tvName?: string; animeName?: string } = {};
  const pick = (raw: string | undefined): string | undefined => {
    const trimmed = raw?.trim();
    return trimmed ? trimmed : undefined;
  };
  const root = pick(env.MEDIA_TRACK_LIBRARY_ROOT_DIR);
  if (root) opts.rootName = root;
  const movies = pick(env.MEDIA_TRACK_LIBRARY_MOVIES_DIR);
  if (movies) opts.moviesName = movies;
  const tv = pick(env.MEDIA_TRACK_LIBRARY_TV_DIR);
  if (tv) opts.tvName = tv;
  const anime = pick(env.MEDIA_TRACK_LIBRARY_ANIME_DIR);
  if (anime) opts.animeName = anime;
  return opts;
}

const SESSION_SECRET_SETTING_KEY = "session_secret";
/** Sentinel account that owns no data — returned in multi-user mode when there
 *  is no valid session, so reads fail CLOSED (empty) instead of leaking the
 *  default account's data to an unauthenticated caller. Middleware normally
 *  redirects first; this is defense-in-depth. */
export const UNAUTHENTICATED_ACCOUNT_ID = "acct_unauthenticated";

/** Multi-user write path refused an unauthenticated (no/invalid session) caller. */
export class UnauthenticatedAccountError extends Error {
  constructor(message = "未登录，请先登录后再操作。") {
    super(message);
    this.name = "UnauthenticatedAccountError";
  }
}

/** Thrown when a drive mutation is refused because an update is about to swap the web
 *  container. Rechecked INSIDE the in-flight guard so the updater's busy check cannot miss
 *  it: the caller turns it into a "try again after the update" message. */
export class UpdateInProgressError extends Error {
  constructor(message = "正在更新，更新完成后再试。") {
    super(message);
    this.name = "UpdateInProgressError";
  }
}

let sessionSecretCache: string | null = null;

/** The HMAC secret for session cookies: env override, else a generated value
 *  persisted in global app_settings (self-host: stable across restarts, the
 *  operator needn't manage it). */
export async function getSessionSecret(): Promise<string> {
  if (sessionSecretCache) {
    return sessionSecretCache;
  }
  const envSecret = process.env.MEDIA_TRACK_SESSION_SECRET?.trim();
  if (envSecret) {
    sessionSecretCache = envSecret;
    return envSecret;
  }
  const repository = getWorkflowRepository();
  const stored = (await repository.getSetting(SESSION_SECRET_SETTING_KEY))?.trim();
  if (stored) {
    sessionSecretCache = stored;
    return stored;
  }
  const generated = randomBytes(32).toString("hex");
  if (!repository.setSettingIfAbsent) throw new Error("Missing session secret store");
  sessionSecretCache = await repository.setSettingIfAbsent(SESSION_SECRET_SETTING_KEY, generated);
  return sessionSecretCache;
}

export async function browserSession(signed: string, scope: BrowserScope) {
  const id = verifySession(signed, await getSessionSecret());
  if (!id) return null;
  const row = await getWorkflowRepository().getSession(id);
  if (!row || row.accountId !== DEFAULT_ACCOUNT_ID || !row.remoteDevice ||
      row.remoteOrigin !== scope.remoteOrigin || row.remoteEntry !== scope.remoteEntry ||
      !Number.isFinite(Date.parse(row.expiresAt)) || isSessionExpired(row.expiresAt, new Date().toISOString())) return null;
  return row;
}

export async function resolveSessionAccountId(signed: string, scope: BrowserScope) {
  return (await browserSession(signed, scope))?.accountId ?? null;
}

export async function currentBrowser(h: Headers, lanRequired?: boolean) {
  const cookie = singleCookie(h);
  if (!cookie) return null;
  const scope = browserScope(h);
  if (!scope || (scope.remoteEntry === "lan" && !(lanRequired ?? await lanAuthRequired()))) return null;
  return browserSession(cookie, scope);
}

/**
 * The account whose data the current context operates on. Single-user (multi-user
 * disabled) → the implicit default account, with no cookie access (so the worker
 * and non-request contexts are safe). Multi-user → resolve the signed session
 * cookie in a request context; absent/invalid session falls back to the
 * no-data sentinel (fail-closed; middleware redirects to /login first).
 */
/**
 * §7 per-account settings facade. Every settings reader (getLlmConfig,
 * getQualityPreference, getTmdbAccesses, …) takes a `{ getSetting }` source and
 * already falls back to env. Wrapping the repo so `getSetting(key)` resolves
 * `account_settings[account] → global app_settings → (reader's env fallback)`
 * makes ALL of them per-account with ZERO change to the readers themselves:
 * an account's own saved value wins; otherwise the instance-global value (the
 * operator's shared default) applies; otherwise env. acct_default (single-user)
 * has no per-key account_settings, so it reads exactly the global values it
 * always did — single-user behavior is unchanged.
 */
export interface ScopedSettingsReader {
  accountId?: string;
  getCinemaModel?: () => ReturnType<typeof readCinemaModel>;
  getModelRoute?: (role: ModelRole, includeFallback: boolean) => ReturnType<typeof resolveCenterRoute>;
  getSetting(key: string): Promise<string | null>;
  getOwnSetting?(key: string): Promise<string | null>;
  getGlobalSetting?(key: string): Promise<string | null>;
}

export function getAccountScopedSettings(
  accountId: string,
  /** Injectable for callers that already hold the repository (a server action
   *  that also writes through it, a test with a swapped repo). Defaults to the
   *  process-wide one, so every existing call site is unchanged. */
  repo?: Pick<WorkflowRepository, "getAccountSetting" | "getSetting" | "getSyncStateRecord"> &
    Partial<Pick<WorkflowRepository, "compareAndSetAccountSettingsBatch" | "compareAndSetAccountSetting">>,
): {
  accountId: string;
  getCinemaModel?: () => ReturnType<typeof readCinemaModel>;
  getModelRoute?: (role: ModelRole, includeFallback: boolean) => ReturnType<typeof resolveCenterRoute>;
  getSetting(key: string): Promise<string | null>;
  getOwnSetting(key: string): Promise<string | null>;
  getGlobalSetting(key: string): Promise<string | null>;
} {
  // Fail-closed for the unauthenticated sentinel: NEVER fall back to instance-wide
  // global settings when a remote caller arrives with a forged or expired cookie.
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID) {
    return {
      accountId,
      async getSetting(): Promise<string | null> {
        return null;
      },
      async getOwnSetting(): Promise<string | null> {
        return null;
      },
      async getGlobalSetting(): Promise<string | null> {
        return null;
      },
    };
  }
  const repository = repo ?? getWorkflowRepository();
  return {
    accountId,
    getCinemaModel: () => readCinemaModel(accountId, repository),
    ...(repository.compareAndSetAccountSetting ? {
      getModelRoute: (role: ModelRole, includeFallback: boolean) =>
        resolveCenterRoute(repository as WorkflowRepository, accountId, role, includeFallback),
    } : {}),
    async getSetting(key: string): Promise<string | null> {
      const own = await repository.getAccountSetting(accountId, key);
      if (own !== null && own !== "") {
        return own;
      }
      return repository.getSetting(key);
    },
    // The account's own row only, no fallback: for readers that must enforce ownership
    // tier pairing (getLlmConfig, resolveAgentModelConfig, getProwlarrConfig, getJevConfig)
    // so an account-owned URL can never borrow an operator/instance API key.
    async getOwnSetting(key: string): Promise<string | null> {
      return repository.getAccountSetting(accountId, key);
    },
    async getGlobalSetting(key: string): Promise<string | null> {
      return repository.getSetting(key);
    },
  };
}

/**
 * Tree model: resolve the active workspace scope {accountId, connectedStorageId}
 * for a page/data read. `storageId` is the /w/<storageId> route param (undefined
 * on root routes → the account's primary drive). Throws WorkspaceNotFoundError
 * when the param names a drive the account does not own — the route layer maps
 * that to a 404. With no drives bound yet, connectedStorageId is null (single-user
 * fresh; reads then fall back to account-only, unchanged behavior).
 */
export async function getActiveWorkspaceScope(storageId?: string): Promise<WorkflowScope> {
  const accountId = await getCurrentAccountId();
  await managedFor(getWorkflowRepository())?.currentRepository();
  if (storageId === undefined) {
    return { accountId, connectedStorageId: null };
  }
  const storages = await getWorkflowRepository().listConnectedStorages(accountId);
  const registered = storages.filter((storage) => isRegisteredStorageProvider(storage.provider));
  const byRef = storageId.startsWith("ref_")
    ? registered.find((storage) => settingsDriveId(storage.id, storage.providerUid) === storageId)?.id
    : undefined;
  const connectedStorageId = pickWorkspaceStorageId(registered, byRef ?? storageId);
  return { accountId, connectedStorageId };
}

/** 通知页/角标只展示最近 N 天 —— 旧通知不再堆积。 */
export const NOTIFICATION_WINDOW_DAYS = 7;

/** ISO cutoff for the notification window (now − NOTIFICATION_WINDOW_DAYS). */
export function notificationWindowSince(): string {
  return new Date(Date.now() - NOTIFICATION_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

async function clearTitleIntentNoteOnUntrack(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting" | "listTrackedSeasonStates">,
  accountId: string,
  tmdbId: number,
  mediaKind: "movie" | "tv",
): Promise<void> {
  try {
    const remaining = await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null });
    const stillTracked = remaining.some(
      (s) => s.title.tmdbId === tmdbId && (s.title.type === "movie") === (mediaKind === "movie"),
    );
    if (stillTracked) return;
    const types: Array<"movie" | "tv" | "anime"> = mediaKind === "movie" ? ["movie"] : ["tv", "anime"];
    for (const type of types) {
      const key = buildTitleIntentNoteSettingKey(type, tmdbId);
      const cur = await repo.getAccountSetting(accountId, key);
      if (cur !== null && cur !== "") {
        await repo.setAccountSetting(accountId, key, "");
      }
    }
  } catch {
    // Best-effort cleanup; never fail a completed untrack
  }
}

export interface UntrackOptions {
  /** 默认 false。true = 取消追踪后删除网盘中本片已入库目录。 */
  deleteDriveFiles?: boolean;
  /** 测试注入清理执行器工厂（缺省为 createLibraryCleanupExecutorForStorage）。 */
  createCleanupExecutor?: (storage: ConnectedStorage) => StorageExecutor;
  /** 测试注入本地外挂字幕根目录。 */
  subtitlesRootDir?: string;
}

export interface UntrackFileCleanupSummary {
  drives: LibraryCleanupDriveResult[];
  localSubtitlesRemoved: number;
}

/** 取消追踪:解析当前工作区 scope 后委派仓库删除该剧/季的追踪记录。
 *  默认保留网盘文件；当 options.deleteDriveFiles === true 时按「只读核验 → 删 DB → 删远端目录 + 本地外挂字幕」执行。
 *  mediaKind 区分 movie/tv 命名空间(同一数字 id 可同时是电影和剧集)。 */
export async function untrackTrackedTitle(
  tmdbId: number,
  storageId: string | undefined,
  mediaKind: "movie" | "tv",
  seasonNumber?: number,
  options?: UntrackOptions,
): Promise<{
  status: "untracked" | "not_found" | "in_flight";
  removedSeasons: number;
  fileCleanup?: UntrackFileCleanupSummary;
}> {
  if (options?.deleteDriveFiles !== true) {
    const scope = await getActiveWorkspaceScope(storageId);
    const repo = getWorkflowRepository();
    if (scope.connectedStorageId !== null) {
      const res = await repo.untrackTitle(tmdbId, scope, mediaKind, seasonNumber);
      if (res.status === "untracked" && seasonNumber === undefined) {
        await clearTitleIntentNoteOnUntrack(repo, scope.accountId, tmdbId, mediaKind);
      }
      return res;
    }
    const states = (await repo.listTrackedSeasonStates(scope)).filter(
      (state) =>
        state.title.tmdbId === tmdbId &&
        (state.title.type === "movie") === (mediaKind === "movie") &&
        (seasonNumber === undefined || state.season.seasonNumber === seasonNumber),
    );
    if (states.length === 0) {
      return { status: "not_found", removedSeasons: 0 };
    }
    const targetSeasonIds = new Set(states.map((s) => s.season.id));
    const activeRuns = await repo.listActiveWorkflowRuns(scope);
    const hasActiveRun = activeRuns.some(
      (snap) =>
        snap.title.tmdbId === tmdbId &&
        (snap.title.type === "movie") === (mediaKind === "movie") &&
        ((snap.workflowRun.status === "running" && snap.workflowRun.kind !== "staging_recovery" && targetSeasonIds.has(snap.season.id)) ||
          snap.workflowRun.kind === "replace_request"),
    );
    if (hasActiveRun) {
      return { status: "in_flight", removedSeasons: 0 };
    }
    const storageIds = [...new Set(states.map((s) => s.connectedStorageId))];
    let removedSeasons = 0;
    for (const sid of storageIds) {
      const res = await repo.untrackTitle(
        tmdbId,
        { accountId: scope.accountId, connectedStorageId: sid },
        mediaKind,
        seasonNumber,
      );
      if (res.status === "in_flight") {
        return res;
      }
      if (res.status === "untracked") {
        removedSeasons += res.removedSeasons;
      }
    }
    const finalStatus = removedSeasons > 0 ? "untracked" : "not_found";
    if (finalStatus === "untracked" && seasonNumber === undefined) {
      await clearTitleIntentNoteOnUntrack(repo, scope.accountId, tmdbId, mediaKind);
    }
    return { status: finalStatus, removedSeasons };
  }

  // deleteDriveFiles === true: 1) Read + structural verify -> 2) DB untrack -> 3) Remote delete + local subtitles
  const scope = await getActiveWorkspaceScope(storageId);
  const repo = getWorkflowRepository();
  const allTitleStates = (await repo.listTrackedSeasonStates(scope)).filter(
    (state) =>
      state.title.tmdbId === tmdbId &&
      (state.title.type === "movie") === (mediaKind === "movie"),
  );
  const targetStates = allTitleStates.filter(
    (state) => seasonNumber === undefined || state.season.seasonNumber === seasonNumber,
  );
  if (targetStates.length === 0) {
    return { status: "not_found", removedSeasons: 0 };
  }

  // Strict in-flight guard: ANY queued or running workflow on target seasons
  // (including hidden `staging_recovery` runs) or title-wide `replace_request` blocks deletion.
  const targetSeasonIds = new Set(targetStates.map((s) => s.season.id));
  const activeRuns = await repo.listActiveWorkflowRuns(scope);
  const hasActiveRun = activeRuns.some(
    (snap) =>
      snap.title.tmdbId === tmdbId &&
      (snap.title.type === "movie") === (mediaKind === "movie") &&
      (targetSeasonIds.has(snap.season.id) || snap.workflowRun.kind === "replace_request"),
  );
  if (hasActiveRun) {
    return { status: "in_flight", removedSeasons: 0 };
  }

  const connectedStorages = await repo.listConnectedStorages(scope.accountId);
  const storageById = new Map(connectedStorages.map((s) => [s.id, s]));
  const executorFactory = options.createCleanupExecutor ?? createLibraryCleanupExecutorForStorage;
  const storageIds = [...new Set(targetStates.map((s) => s.connectedStorageId))];

  type PlannedDriveCleanup =
    | {
        sid: string | null;
        kind: "direct";
        result: LibraryCleanupDriveResult;
      }
    | {
        sid: string;
        kind: "planned";
        drive: LibraryCleanupDrive;
        executor: StorageExecutor | null;
        plan: LibraryCleanupPlan;
      };

  const plannedEntries: PlannedDriveCleanup[] = [];
  for (const sid of storageIds) {
    const statesOnDrive = targetStates.filter((s) => s.connectedStorageId === sid);
    const allStatesOnDrive = allTitleStates.filter((s) => s.connectedStorageId === sid);
    const allSeasonNums = new Set(allStatesOnDrive.map((s) => s.season.seasonNumber));
    const targetSeasonNums = new Set(statesOnDrive.map((s) => s.season.seasonNumber));
    const wholeTitle = [...allSeasonNums].every((num) => targetSeasonNums.has(num));

    if (sid === null || !storageById.has(sid)) {
      plannedEntries.push({
        sid,
        kind: "direct",
        result: {
          storageId: sid ?? "unscoped",
          driveLabel: "未绑定网盘",
          outcome: "skipped_unverified",
          removedDirectories: 0,
          reason: "未找到关联的网盘配置，远端文件未删除",
        },
      });
      continue;
    }

    const storage = storageById.get(sid)!;
    const brand = isRegisteredStorageProvider(storage.provider)
      ? getStorageBrand(storage.provider)
      : null;
    const driveLabel = shortDriveLabel(
      storage.label?.trim() || brand?.label || storage.provider,
    );
    const drive: LibraryCleanupDrive = {
      storageId: storage.id,
      provider: storage.provider,
      driveLabel,
      status: storage.status,
      rootCid: storage.rootCid,
      moviesCid: storage.moviesCid,
      tvCid: storage.tvCid,
      animeCid: storage.animeCid,
      provisionRootId: brand?.provisionRootId ?? "0",
    };
    const repTitle = statesOnDrive[0]!.title;
    const cleanupTarget: LibraryCleanupTarget = {
      drive,
      title: {
        tmdbId: repTitle.tmdbId,
        type: repTitle.type,
        title: repTitle.title,
        year: repTitle.year ?? null,
      },
      seasons: statesOnDrive.map((s) => ({
        seasonNumber: s.season.seasonNumber,
        storageDirectoryId: s.season.storageDirectoryId,
      })),
      wholeTitle,
    };

    if (storage.status !== "active") {
      const offlinePlan = await planLibraryCleanup(cleanupTarget, {
        listChildDirectories: async () => [],
      });
      plannedEntries.push({
        sid,
        kind: "planned",
        drive,
        executor: null,
        plan: offlinePlan,
      });
      continue;
    }

    try {
      const executor = executorFactory(storage);
      const plan = await planLibraryCleanup(cleanupTarget, executor);
      plannedEntries.push({
        sid,
        kind: "planned",
        drive,
        executor,
        plan,
      });
    } catch {
      plannedEntries.push({
        sid,
        kind: "planned",
        drive,
        executor: null,
        plan: {
          storageId: storage.id,
          ok: false,
          outcome: "failed",
          reason: `读取${driveLabel}目录失败，远端文件未删除`,
        },
      });
    }
  }

  // DB untrack BEFORE any irreversible remote deletion. If a concurrent patrol
  // claimed a run between our check and untrackTitle, abort with zero remote deletes.
  const untrackedEntries: PlannedDriveCleanup[] = [];
  let removedSeasons = 0;
  for (const entry of plannedEntries) {
    const res = await repo.untrackTitle(
      tmdbId,
      { accountId: scope.accountId, connectedStorageId: entry.sid },
      mediaKind,
      seasonNumber,
    );
    if (res.status === "in_flight") {
      return { status: "in_flight", removedSeasons };
    }
    if (res.status === "untracked") {
      removedSeasons += res.removedSeasons;
      untrackedEntries.push(entry);
    }
  }
  if (removedSeasons === 0) {
    return { status: "not_found", removedSeasons: 0 };
  }

  const driveResults: LibraryCleanupDriveResult[] = [];
  for (const entry of untrackedEntries) {
    if (entry.kind === "direct") {
      driveResults.push(entry.result);
      continue;
    }
    if (!entry.plan.ok || !entry.executor) {
      const nonExecPlan = entry.plan as Extract<LibraryCleanupPlan, { ok: false }>;
      driveResults.push({
        storageId: entry.drive.storageId,
        driveLabel: entry.drive.driveLabel,
        outcome: nonExecPlan.outcome,
        removedDirectories: 0,
        reason: nonExecPlan.reason,
      });
      continue;
    }
    try {
      const driveRes = await executeLibraryCleanup(
        entry.plan,
        {
          storageId: entry.drive.storageId,
          driveLabel: entry.drive.driveLabel,
          provider: entry.drive.provider,
        },
        entry.executor,
      );
      driveResults.push(driveRes);
    } catch {
      driveResults.push({
        storageId: entry.drive.storageId,
        driveLabel: entry.drive.driveLabel,
        outcome: "failed",
        removedDirectories: 0,
        reason: `${entry.drive.driveLabel}远端文件未删除，可在网盘中手动删除`,
      });
    }
  }

  let localSubtitlesRemoved = 0;
  if (repo.listLocalSubtitles && repo.deleteLocalSubtitle) {
    const mediaTypes = Array.from(new Set(targetStates.map((s) => s.title.type)));
    for (const mt of mediaTypes) {
      try {
        const subs = await repo.listLocalSubtitles({
          accountId: scope.accountId,
          tmdbId,
          mediaType: mt,
        });
        for (const sub of subs) {
          if (seasonNumber !== undefined && sub.seasonNumber !== seasonNumber) {
            continue;
          }
          try {
            const deleted = await deleteLocalSubtitleFileAndRecord({
              ...subtitleRoot(repo), repository: repo,
              accountId: scope.accountId,
              id: sub.id,
              ...(options.subtitlesRootDir !== undefined
                ? { rootDir: options.subtitlesRootDir }
                : {}),
            });
            if (deleted) {
              localSubtitlesRemoved += 1;
            }
          } catch {
            // Best-effort per subtitle; never fail a completed untrack
          }
        }
      } catch {
        // Best-effort; never fail a completed untrack
      }
    }
  }

  if (seasonNumber === undefined) {
    await clearTitleIntentNoteOnUntrack(repo, scope.accountId, tmdbId, mediaKind);
  }

  return {
    status: "untracked",
    removedSeasons,
    fileCleanup: {
      drives: driveResults,
      localSubtitlesRemoved,
    },
  };
}

/** Resolve a global page's (通知/活动/设置) active workspace from its `?w` param.
 *  When `w` is omitted, returns the unified cross-drive scope (`connectedStorageId: null`)
 *  so notifications and activity show all drives of the account. */
export async function resolveGlobalWorkspace(w: string | undefined): Promise<{
  accountId: string;
  connectedStorageId: string | null;
  basePath: string;
  activeStorageId: string | undefined;
  settingsStorageId?: string;
}> {
  const accountId = await getCurrentAccountId();
  if (!w) {
    return { accountId, connectedStorageId: null, basePath: "/", activeStorageId: undefined };
  }
  const storages = (await getWorkflowRepository().listConnectedStorages(accountId)).filter((storage) =>
    isRegisteredStorageProvider(storage.provider),
  );
  const selected = storages.find(d => settingsDriveId(d.id, d.providerUid) === w);
  const resolved = resolveWorkspaceFromParam(storages, selected?.id ?? w);
  const active = storages.find(d => d.id === resolved.activeStorageId);
  return { accountId, ...resolved, ...(active && { settingsStorageId: settingsDriveId(active.id, active.providerUid) }) };
}

/** Count the account's registered drives (115/quark). Used to gate multi-drive
 *  UI like the search isolation note (only meaningful at ≥2 drives). */
export async function getRegisteredDriveCount(): Promise<number> {
  const accountId = await getCurrentAccountId();
  const storages = await getWorkflowRepository().listConnectedStorages(accountId);
  return storages.filter((storage) => isRegisteredStorageProvider(storage.provider)).length;
}

export { isRemoteRequest } from "./request-boundary";

/** Public requests always require a default-account session, even before first setup. */
export function resolveSingleUserAccount(opts: {
  hasPassword: LoginPasswordState;
  isRemote: boolean;
  requireLanAuth?: boolean;
  sessionAccountId: string | null;
}): string {
  if (!opts.isRemote && (!opts.requireLanAuth || opts.hasPassword === false)) return DEFAULT_ACCOUNT_ID;
  // 远程：必须持有 acct_default 自己的有效 session，与是否设过密码无关
  return opts.sessionAccountId === DEFAULT_ACCOUNT_ID
    ? DEFAULT_ACCOUNT_ID
    : UNAUTHENTICATED_ACCOUNT_ID;
}

export async function getCurrentAccountId(h?: Headers): Promise<string> {
  if (!h) {
    try {
      h = await (await import("next/headers")).headers();
    } catch {
      // The in-process worker has no Next request scope.
      return DEFAULT_ACCOUNT_ID;
    }
  }
  if (isDemoMode() || verifiedTailnet(h)) return DEFAULT_ACCOUNT_ID;
  const isRemote = isRemoteRequest(h);
  try {
    const requireLanAuth = !isRemote && await lanAuthRequired();
    const browser = isRemote || requireLanAuth ? await currentBrowser(h, requireLanAuth) : null;
    return resolveSingleUserAccount({ hasPassword: "unknown", isRemote, requireLanAuth, sessionAccountId: browser?.accountId ?? null });
  } catch {
    return UNAUTHENTICATED_ACCOUNT_ID;
  }
}

/**
 * Account id for write/bind mutations. The sentinel `acct_unauthenticated` is
 * only ever produced by an auth failure, so it must never reach a write path —
 * reject it unconditionally rather than re-deriving whether the instance is
 * gated (that second read could disagree with the first).
 */
export async function requireAuthenticatedAccountId(headers?: Headers): Promise<string> {
  const accountId = await getCurrentAccountId(headers);
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID) {
    throw new UnauthenticatedAccountError();
  }
  return accountId;
}

export async function ensureDemoSeeded(targetRepository: WorkflowRepository): Promise<void> {
  // Only the public read-only demo deploy should ever be seeded. Without this
  // gate, a fresh SELF-HOSTED instance (empty DB) would get demo fake drives
  // (demo115/demoquark) + fake tracked titles auto-inserted into acct_default on
  // first page load — confusing garbage that looks like the owner bound real
  // drives. Gate on isDemoMode() so only the Vercel demo (MEDIA_TRACK_DEMO_MODE=1)
  // reaches the emptiness check below; non-demo instances never seed.
  if (!isDemoMode()) {
    return;
  }
  if (process.env.MEDIA_TRACK_DEMO_SEED === "0") {
    return;
  }
  demoSeedPromise ??= seedDemoIfEmpty(targetRepository);
  await demoSeedPromise;
}

export async function getWorkflowStatusView(
  targetRepository: WorkflowRepository,
  accountId?: string,
): Promise<TrackedSeasonStatusView | null> {
  const resolvedAccountId = accountId ?? (await getCurrentAccountId());
  const trackedStates = await targetRepository.listTrackedSeasonStates(resolvedAccountId);
  // The spotlight is the season that still needs attention: prefer an
  // actively-airing season over completed ones.
  const firstTracked =
    trackedStates.find((state) => state.season.status === "active") ?? trackedStates[0];
  if (!firstTracked) {
    return null;
  }
  // Read the spotlight season on the SAME drive it was picked from — the same
  // season may be tracked on other drives with different episode states.
  return getTrackedSeasonStatusView({
    repository: targetRepository,
    trackedSeasonId: firstTracked.season.id,
    scope: { accountId: resolvedAccountId, connectedStorageId: firstTracked.connectedStorageId },
  });
}

async function queueAccount(accountId?: string) {
  return accountId && accountId !== UNAUTHENTICATED_ACCOUNT_ID ? accountId : await requireAuthenticatedAccountId().catch(() => null);
}

interface OrderDetails { title?: string; note?: string; mediaType?: MediaType }
function candidateOrder(candidateId: string, op: "tracking" | "series", details?: OrderDetails) {
  const movie = op === "tracking" ? parseMovieCandidateId(candidateId) : null;
  const tv = op === "series" ? parseSeriesCandidateId(candidateId) : parseTvCandidateId(candidateId);
  const tmdbId = movie ?? tv?.tmdbId;
  if (!tmdbId || !Number.isSafeInteger(tmdbId)) return null;
  const mediaType: MediaType = movie != null ? "movie" : details?.mediaType === "anime" ? "anime" : "tv";
  return { op: op === "series" ? "track_series" as const : movie != null ? "track_movie" as const : "track_season" as const,
    target: {
      // Older Sync executors expect a season suffix. For a whole-series order it is only an anchor.
      candidateId: op === "series" ? `tmdb_tv_${tmdbId}_s${tv?.seasonNumber ?? 1}` : candidateId,
      tmdbId, mediaType, title: details?.title || findDemoCandidateByTmdbId(tmdbId)?.title || (movie != null ? "电影" : "剧集"),
      ...(tv?.seasonNumber !== undefined ? { seasonNumber: tv.seasonNumber } : {}),
    }, ...(details?.note ? { note: details.note } : {}) };
}

async function withTitleIntent<T extends LocalAcquisitionResult>(repo: WorkflowRepository, accountId: string,
  target: { mediaType: MediaType; tmdbId: number } | undefined, note: string | undefined, run: () => Promise<T>): Promise<T> {
  if (!target || !note) return run();
  const key = buildTitleIntentNoteSettingKey(target.mediaType, target.tmdbId);
  await repo.setAccountSetting(accountId, key, JSON.stringify({ v: 1, note, createdAt: new Date().toISOString(), source: "muse_approval" }));
  const result = await run();
  if (result.status === "unsupported") await repo.setAccountSetting(accountId, key, "").catch(() => undefined);
  return result;
}

export async function queueCandidateTracking(candidateId: string, connectedStorageId?: string | null,
  accountIdOverride?: string, details?: OrderDetails): Promise<CandidateTrackingRequestResult> {
  const accountId = await queueAccount(accountIdOverride);
  if (!accountId) return { status: "unsupported", message: "未登录，无法获取。" };
  const order = candidateOrder(candidateId, "tracking", details);
  return routeMediarySyncAcquisition({ accountId, ...(connectedStorageId !== undefined ? { storageId: connectedStorageId } : {}),
    prepare: () => order, runLocal: () => withTitleIntent(getWorkflowRepository(), accountId, order?.target, details?.note,
      () => queueCandidateTrackingLocal(candidateId, connectedStorageId, accountId)) });
}

export async function queueCandidateTrackingLocal(candidateId: string, connectedStorageId: string | null | undefined,
  accountId: string): Promise<LocalTrackingRequestResult> {
  const llmError = await acquireLlmPreflightError(accountId);
  if (llmError) return { status: "unsupported", code: "llm_not_configured", message: llmError };
  const pinnedStorage = Boolean(connectedStorageId && connectedStorageId.trim());
  const workspace = await resolveQueueStorage(accountId, connectedStorageId);
  const discoveryBlock = await checkQueueDiscovery(getWorkflowRepository(), accountId, workspace, connectedStorageId);
  if (discoveryBlock) return discoveryBlock;
  const movieTmdbId = parseMovieCandidateId(candidateId);
  if (movieTmdbId !== null) {
    const movie = await movieTargetFromTmdbId(movieTmdbId, accountId);
    if (!movie) {
      return { status: "unsupported", message: "无法获取该电影的信息。" };
    }
    const request = await queueMovieAcquisition({
      title: movie.title,
      keyword: movie.keyword,
      repository: getWorkflowRepository(),
      accountId,
      connectedStorageId: workspace.id,
      ...(pinnedStorage ? { pinnedStorage: true } : {}),
    });
    return {
      status: request.status === "queued" ? "queued" : request.status,
      workflowRunId: request.workflowRunId,
      trackedSeasonId: `${movie.title.id}_movie`,
    };
  }

  const target = await trackingTargetFromCandidateId(candidateId, accountId);
  if (!target) {
    return {
      status: "unsupported",
      message: "暂时只支持剧集第 1 季的后台获取。",
    };
  }

  const request = await queueTrackingInitialization({
    ...(target.airDates && { airDates: target.airDates }),
    title: target.title,
    season: target.season,
    keyword: target.keyword,
    repository: getWorkflowRepository(),
    accountId,
    connectedStorageId: workspace.id,
    ...(pinnedStorage ? { pinnedStorage: true } : {}),
  });
  const status = request.status === "completed" ? "queued" : request.status;

  return {
    status,
    workflowRunId: request.workflowRunId,
    trackedSeasonId: request.trackedSeasonId,
  };
}

/**
 * Crash recovery for the single-instance in-process worker: any run still
 * "running" when the server (re)starts is orphaned by a dead worker (only this
 * process executes runs), so requeue it to be claimed again — EXCEPT kinds with
 * no queue claimer (see `isQueueClaimableKind`), which are terminal-failed
 * instead: parking those in `queued` strands them and blocks the season.
 * Returns the requeued count (terminal-failed runs are not counted).
 */
const isSyncExecutionBlocked = async (accountId: string) =>
  await isMediarySyncFollower(accountId) || await isMediarySyncQuarantined(accountId);

export async function recoverOrphanedRuns(): Promise<number> {
  const repository = getWorkflowRepository();
  if (await isSyncExecutionBlocked(DEFAULT_ACCOUNT_ID)) return 0;
  // Crash recovery has no per-account scope. Never reopen an evicted account's
  // runs as a side effect of recovery for another account.
  for (const account of await repository.listAccounts()) {
    if (account.id !== DEFAULT_ACCOUNT_ID && await isSyncExecutionBlocked(account.id)) return 0;
  }
  return repository.requeueRunningWorkflowRuns();
}

/**
 * §7 P0 startup migration (idempotent): move a pre-multi-account deployment's
 * single global 115 cookie into a `connected_storages` row owned by the implicit
 * default account, with CIDs from the env the worker used to read. Single-user
 * deployments see no behavior change — the worker resolves the same cookie, just
 * from the per-account connection record. Snapshot and credential protection
 * failures stop startup. Ordinary transient DB failures recover on the next poll.
 */
export async function runStartupMigrations(): Promise<void> {
  try {
    const managed = managedFor(getWorkflowRepository());
    // The first local read authenticates the primary vault and backfills legacy
    // credentials even if restore switches immediately to a mounted cinema.
    await managed?.start();
    if (managed?.attached) {
      // Never import an environment cookie, recover queued runs or start
      // patrol against a not-yet-verified cinema after a restart.
      if (managed.role !== "standalone") await managed.action({ op: "sync" });
      return;
    }
    const result = await migrateLegacyCookieToDefaultAccount({
      repository: getWorkflowRepository(),
      env: process.env,
      now: new Date().toISOString(),
    });
    if (result.migrated) {
      console.log(
        `[media-track] migrated legacy 115 cookie → ${DEFAULT_ACCOUNT_ID} connected_storage`,
      );
    }
    // Tree model: pin legacy tracked rows (null connected_storage_id) to each
    // account's primary drive. Runs after the cookie migration so acct_default
    // has its drive. Idempotent — already-pinned rows are untouched.
    const filled = await getWorkflowRepository().backfillConnectedStorageId();
    if (filled > 0) {
      console.log(`[media-track] backfilled connected_storage_id on ${filled} legacy row(s)`);
    }
  } catch (error) {
    // A rejected Next instrumentation hook can leave standalone listening
    // forever with HTTP 500. The snapshot transaction has already rolled back.
    if (error instanceof PrimaryVaultError) throw error;
    if (error instanceof MigrationSnapshotError) {
      console.error("[media-track]", error.message);
      process.exit(1);
    }
    console.error(`[media-track] startup migration failed: ${String(error)}`);
  }
}

/** Read the title-specific acquisition preference for the claimed run's account. */
async function readTitleIntentNoteForRun(
  accountId: string,
  target: { mediaType: MediaType; tmdbId: number } | undefined,
  repository: Pick<WorkflowRepository, "getAccountSetting"> = getWorkflowRepository(),
): Promise<string | undefined> {
  if (!target || !Number.isInteger(target.tmdbId) || target.tmdbId <= 0) {
    return undefined;
  }
  try {
    if (target.mediaType === "movie") {
      const raw = await repository.getAccountSetting(
        accountId,
        buildTitleIntentNoteSettingKey("movie", target.tmdbId),
      );
      return parseTitleIntentNoteSetting(raw)?.note;
    }
    // TV and anime share the TMDB `/tv/<id>` namespace (Muse `acquireSeries` defaults
    // `mediaType` to `"tv"` before `prepareSeriesTarget` classifies anime vs tv).
    const primaryType: "tv" | "anime" = target.mediaType === "anime" ? "anime" : "tv";
    const siblingType: "tv" | "anime" = primaryType === "anime" ? "tv" : "anime";
    const [rawPrimary, rawSibling] = await Promise.all([
      repository.getAccountSetting(accountId, buildTitleIntentNoteSettingKey(primaryType, target.tmdbId)),
      repository.getAccountSetting(accountId, buildTitleIntentNoteSettingKey(siblingType, target.tmdbId)),
    ]);
    const parsedPrimary = parseTitleIntentNoteSetting(rawPrimary);
    const parsedSibling = parseTitleIntentNoteSetting(rawSibling);
    if (parsedPrimary && parsedSibling) {
      return parsedSibling.createdAt > parsedPrimary.createdAt
        ? parsedSibling.note
        : parsedPrimary.note;
    }
    return parsedPrimary?.note ?? parsedSibling?.note;
  } catch {
    return undefined;
  }
}

interface WorkerTarget { mediaType: MediaType; tmdbId: number; webTitles?: string[]; pinnedStorageId?: string }

export function extractPinnedStorageId(run: Pick<WorkflowRun, "auditEvents">): string | undefined {
  for (const ev of run.auditEvents) {
    const pinned = ev.data?.pinnedStorageId;
    if (typeof pinned === "string" && pinned.trim()) return pinned.trim();
  }
  return undefined;
}

/** Patrol replacements and crashed movie patrols also reach the queue.
 * Require affirmative evidence that the user ordered or retried this run. */
export function isUserDiscoveryRun(run: Pick<WorkflowRun, "kind" | "auditEvents">): boolean {
  if (run.kind === "staging_recovery" || run.kind === "type3_monitor") return false;
  return run.auditEvents.some(event => event.type === "workflow_manual_retried" ||
    (run.kind === "replace_request" && event.type === "replace_request_queued" && event.data?.origin === "user") ||
    (run.kind === "movie_init" && event.type === "movie_init_queued") ||
    (run.kind === "type1_package_init" && event.type === "series_init_queued") ||
    (run.kind === "type2_init" && event.type === "tracking_request_queued"));
}

function runnerSubtitleRoot(repo: WorkflowRepository): { subtitlesRootDir?: string } {
  const { rootDir } = subtitleRoot(repo);
  return rootDir === undefined ? {} : { subtitlesRootDir: rootDir };
}

export function buildAccountContextResolver(
  resolveRunTarget?: (
    accountId: string,
    connectedStorageId?: string | null,
  ) => WorkerTarget | undefined,
): ResolveAccountWorkerContext {
  return async (accountId: string, connectedStorageId?: string | null) => {
    // Per-account settings (account_settings → global → env) drive the agent
    // model, resource providers, language and quality — so each user's
    // acquisition searches with THEIR config (operator's global/env is the
    // shared fallback when an account hasn't set its own). The 115 storage +
    // landing CIDs are resolved per (account, storage) so the run lands on the
    // specific drive it was queued onto.
    const scoped = getAccountScopedSettings(accountId);
    const parents = await getWorkerStorageParents(accountId, connectedStorageId);
    const {
      model,
      llmConfig,
      preferredLanguage,
      qualityPreference,
      selectionPreference: globalSelectionPreference,
      titleResearch,
    } = await getAgentModel(scoped);
    const target = resolveRunTarget?.(accountId, connectedStorageId);
    const titleNote = await readTitleIntentNoteForRun(accountId, target);
    const selectionPreference = composeSelectionPreferenceWithTitleNote(
      globalSelectionPreference,
      titleNote,
    );
    // The run's drive brand limits which connector channels can be used;
    // when no drive resolves, fall back to the 115 channels.
    const driveProvider =
      (await getAccountStorageCredentials(accountId, connectedStorageId))?.provider ?? "pan115";
    const [subtitleConfig, tmdbAccesses] = await Promise.all([getAccountSubtitleConfig(scoped), getTmdbAccesses(scoped)]);
    const { assrtToken } = subtitleConfig;
    const metadataProvider = createTmdbMetadataProvider(tmdbAccesses);
    // Per-account: undefined unless THIS account set a key, enabled the prefilter
    // and the save-time probe passed. Undefined → the orchestrator keeps the bare
    // provider, so an unconfigured account costs exactly zero Jev calls.
    const jevJudge = await resolveJevJudge(scoped);
    // Agent memory is on unless THIS account switched it off (Settings → AI 模型).
    // Best-effort like every memory step: a failing read must not fail a runnable job —
    // fall back to the default (on); the orchestrator swallows later store failures.
    const agentMemory = await isAgentMemoryEnabled(getWorkflowRepository(), accountId).catch((error: unknown) => {
      console.log(`[memory] agent_memory_enabled read failed (defaulting on): ${error instanceof Error ? error.message : String(error)}`);
      return true;
    });
    const allDrives = await resolveAccountActiveDrives(accountId);
    const drives = target?.pinnedStorageId
      ? allDrives.filter((d) => d.storageId === target.pinnedStorageId)
      : allDrives;
    const activeProviders =
      drives.length > 0 ? drives.map((d) => d.provider) : [driveProvider];
    return {
      storage: await getWorkerStorageExecutor(accountId, connectedStorageId),
      resourceProvider: await getWorkerResourceProvider(scoped, activeProviders, accountId, undefined, { webTitles: target?.webTitles }),
      storageProvider: driveProvider,
      model,
      // The worker uses this ONLY to pick the free-preset failure copy for THIS
      // account's acquisitions (isFreeLlmPreset) — multi-user accounts each get
      // their own Kilo/BYO verdict.
      llmConfig,
      ...(assrtToken === undefined ? {} : { assrtToken }),
      subtitleConfig,
      ...runnerSubtitleRoot(getWorkflowRepository()),
      metadataProvider,
      titleResearch,
      ...(jevJudge === undefined ? {} : { jevJudge }),
      agentMemory,
      ...(preferredLanguage === undefined ? {} : { preferredLanguage }),
      ...(qualityPreference === undefined ? {} : { qualityPreference }),
      ...(selectionPreference === undefined ? {} : { selectionPreference }),
      storageParentDirectoryId: parents.tv,
      animeStorageParentDirectoryId: parents.anime,
      moviesParentDirectoryId: parents.movies,
      ...(drives.length > 0 ? { drives } : {}),
    };
  };
}

/** Read the account's user-configured drive priority order (`drive_order` setting). */
export async function getAccountDriveOrder(
  accountId: string,
  repository: Pick<WorkflowRepository, "getAccountSetting"> = getWorkflowRepository(),
): Promise<string[]> {
  try {
    const raw = await repository.getAccountSetting(accountId, DRIVE_ORDER_SETTING_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.trim() !== "");
  } catch {
    return [];
  }
}

/** Persist the account's user-configured drive priority order (`drive_order` setting). */
export async function setAccountDriveOrder(
  accountId: string,
  driveIds: readonly string[],
  repository: Pick<WorkflowRepository, "setAccountSetting"> = getWorkflowRepository(),
): Promise<void> {
  const unique = [...new Set(driveIds.map((id) => id.trim()).filter(Boolean))];
  await repository.setAccountSetting(accountId, DRIVE_ORDER_SETTING_KEY, JSON.stringify(unique));
}

/**
 * Resolve all active, registered drives for `accountId` in the user's configured
 * priority order (`drive_order`, falling back to `created_at`). Each entry carries
 * its own StorageExecutor, its own provisioned category parents (`tv`, `anime`,
 * `movies`), and its cached space info.
 *
 * ⚠️ Unlike `getWorkerStorageParents`, non-115 drives NEVER fall back to the
 * global 115 env CIDs (`TV_SHOWS_CID`, etc.); a drive whose category CIDs are
 * missing and cannot be self-healed is skipped rather than given another drive's CIDs.
 */
export async function resolveAccountActiveDrives(
  accountId: string = DEFAULT_ACCOUNT_ID,
): Promise<AcquisitionDriveContext[]> {
  const adapter = process.env.MEDIA_TRACK_STORAGE_ADAPTER ?? "fake";
  if (adapter !== "115") {
    return [];
  }
  try {
    const repo = getWorkflowRepository();
    const rows = (await repo.listConnectedStorages(accountId)).filter(
      (row) => row.status === "active" && isRegisteredStorageProvider(row.provider),
    );
    if (rows.length === 0) {
      return [];
    }
    const order = await getAccountDriveOrder(accountId, repo);
    const sorted = sortDrivesByOrder(rows, order);
    const resolved = await Promise.all(
      sorted.map(async (row): Promise<AcquisitionDriveContext | null> => {
        try {
          const creds = await getAccountStorageCredentials(accountId, row.id);
          if (!creds || creds.status !== "active") {
            return null;
          }
          const is115 = creds.provider === "pan115";
          const tv = creds.tvCid || (is115 ? storageParentDirectoryId() : "");
          const anime = creds.animeCid || creds.tvCid || (is115 ? animeParentDirectoryId() : "");
          const movies = creds.moviesCid || (is115 ? moviesParentDirectoryId() : "");
          if (!tv || !anime || !movies) {
            return null;
          }
          const [storage, space] = await Promise.all([
            getWorkerStorageExecutor(accountId, row.id),
            resolveCachedDriveSpace(accountId, row.id, "active"),
          ]);
          const brandLabel = getStorageBrand(creds.provider).label;
          return {
            storageId: row.id,
            provider: creds.provider,
            label: row.label?.trim() ? `${brandLabel}（${row.label.trim()}）` : brandLabel,
            storage,
            parents: { tv, anime, movies },
            space,
          };
        } catch {
          console.warn(`[multi-drive] skipping unavailable ${row.provider} drive`);
          return null;
        }
      }),
    );
    return resolved.filter((ctx): ctx is AcquisitionDriveContext => ctx !== null);
  } catch {
    console.warn("[multi-drive] failed to resolve active drives");
    return [];
  }
}

const MOBILE_PROGRESS_SYNC_INTERVAL_MS = 4_000;
const mobileProgressSync = new Map<string, { pending: boolean }>();

function publishMobileRunProgress(accountId: string) {
  const inFlight = mobileProgressSync.get(accountId);
  if (inFlight) { inFlight.pending = true; return; }
  const state = { pending: false };
  mobileProgressSync.set(accountId, state);
  const flush = () => {
    state.pending = false;
    const pause = new Promise<void>(resolve => { setTimeout(resolve, MOBILE_PROGRESS_SYNC_INTERVAL_MS).unref(); });
    // One outstanding sync and at most one trailing update. Do not build up
    // a queue of sync calls behind a busy mutex or an offline transport.
    void Promise.all([pause, runMediarySyncNow(accountId, { primaryOnly: true }).catch(() => undefined)]).then(() => {
      if (state.pending) flush();
      else mobileProgressSync.delete(accountId);
    });
  };
  flush();
}

export function withMobileProgressSync(repo: WorkflowRepository): WorkflowRepository {
  return new Proxy(repo, {
    get(target, prop) {
      if (prop === "updateWorkflowRunProgress") return async (...[runId, progress, accountId]: Parameters<WorkflowRepository["updateWorkflowRunProgress"]>) => {
        await target.updateWorkflowRunProgress(runId, progress);
        if (accountId) publishMobileRunProgress(accountId);
      };
      const member = Reflect.get(target, prop, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

/** Claim and run the next queued run. The in-process worker passes `claim` (its drive
 *  filter and claim callback) so several runs can go at once, never two on one drive;
 *  without it the oldest claimable run is taken, as before. */
export async function runNextQueuedWorkflow(claim?: QueueClaimOptions) {
  // An update is about to replace this process: start nothing new. Queued runs stay
  // queued and run on the new version.
  if (isUpdateHoldActive(Date.now())) {
    return { status: "idle" as const };
  }
  // In flight for the updater's busy check, from here to the claim it guards.
  return whileInFlight(async () => {
    let claimedAccount: string | undefined;
    try {
      return await runNextQueuedWorkflowNow(claim, account => {
        claimedAccount = account;
        void runMediarySyncNow(account);
      });
    } finally {
      if (claimedAccount) {
        const { getVirtualEmbyCatalogCache } = await import("./virtual-emby-proxy");
        getVirtualEmbyCatalogCache().invalidate(claimedAccount);
        void runMediarySyncNow(claimedAccount);
      }
    }
  });
}

async function runNextQueuedWorkflowNow(claim: QueueClaimOptions | undefined, onClaim: (accountId: string) => void) {
  const repository = getWorkflowRepository();
  // §7 form B: the worker resolves each CLAIMED run's account credentials via
  // resolveAccountContext (claim-first), so bob's acquisition lands in bob's 115.
  // The base deps below are the default account's, used as the fallback the
  // resolver overrides per run.
  const accountId = DEFAULT_ACCOUNT_ID;
  const mayExecute = async () => !await isSyncExecutionBlocked(accountId);
  if (!await mayExecute()) return { status: "idle" as const };
  await hydratePan115CookieFromDb();
  // The user's language preference is standing context baked into the agent
  // instance (one global preference), so every workflow — movie, series, type2,
  // anime — searches with it. No per-workflow plumbing.
  const { model, llmConfig, preferredLanguage, qualityPreference, selectionPreference } = await getAgentModel(getAccountScopedSettings(accountId));
  const language = preferredLanguage === undefined ? {} : { preferredLanguage };
  const quality = qualityPreference === undefined ? {} : { qualityPreference };
  const selection = selectionPreference === undefined ? {} : { selectionPreference };
  const storage = await getWorkerStorageExecutor(accountId);
  const parents = await getWorkerStorageParents(accountId);
  // The claimed account gets its own provider from the resolver. Avoid reading the
  // default account's registry and secrets on every idle queue scan.
  const resourceProvider: ResourceProvider = { search: async (input) => (await getWorkerResourceProvider()).search(input) };
  let claimedTarget: WorkerTarget | undefined;
  const claimingRepository: WorkflowRepository = new Proxy(withMobileProgressSync(repository), {
    get(target, prop) {
      if (prop === "claimNextQueuedWorkflowRun") {
        return async (arg: Parameters<WorkflowRepository["claimNextQueuedWorkflowRun"]>[0]) => {
          return withMediarySyncAccountLock(accountId, async () => {
            if (!await mayExecute()) return null;
            const excluded = new Set(arg.excludeConnectedStorageIds);
            let excludeUnbound = arg.excludeUnbound ?? false;
            for (const account of await target.listAccounts()) {
              if (account.id === accountId || !await isSyncExecutionBlocked(account.id)) continue;
              for (const run of await target.listActiveWorkflowRuns(account.id)) {
                if (run.connectedStorageId) excluded.add(run.connectedStorageId);
                else excludeUnbound = true;
              }
            }
            // Sync admission and the account scan above can outlive the runner's hold check.
            if (!mayStartRun()) return null;
            const claimed = await target.claimNextQueuedWorkflowRun({ ...arg, excludeConnectedStorageIds: [...excluded], excludeUnbound });
            if (claimed) {
              const canStart = claimed.accountId === accountId ? canStartMediarySyncWorkflowRunUnderLock : canStartMediarySyncWorkflowRun;
              if (!await canStart(claimed.accountId, claimed.workflowRun.id)) {
                await target.saveWorkflowRunSnapshot({ ...claimed, keepCurrentEpisodes: true, workflowRun: { ...claimed.workflowRun, status: "failed",
                  finishedAt: new Date().toISOString(), auditEvents: [...claimed.workflowRun.auditEvents,
                    { type: "sync_order_refused", message: "同步组当前不允许本机开始这项任务。" }] } });
                return null;
              }
              const { title, originalTitle, aliases } = claimed.title;
              const pinnedStorageId = extractPinnedStorageId(claimed.workflowRun);
              claimedTarget = {
                mediaType: claimed.title.type,
                tmdbId: claimed.title.tmdbId,
                ...(isUserDiscoveryRun(claimed.workflowRun) ? { webTitles: [title, originalTitle, ...(aliases ?? [])].filter(Boolean) } : {}),
                ...(pinnedStorageId ? { pinnedStorageId } : {}),
              };
              onClaim(claimed.accountId);
            }
            return claimed;
          });
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  const resolveAccountContext = buildAccountContextResolver(() => claimedTarget);
  const startedAt = new Date().toISOString();
  const onAuthErrorFreeze = async (id: string, reason: string) => { await freezeConnectedStorage(id, reason); };
  const claimOption = claim === undefined ? {} : { claim };
  // Urgent user messages ("现在处理", written mid-run, or retry after a failure) get a
  // replace_request as soon as the queue is free — never waiting for the patrol.
  try {
    if (await mayExecute()) await enqueueMediaryUrgentReplaceRequests(repository);
  } catch (error) {
    console.error(`[user-message] urgent scan failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const type2 = await runQueuedType2Workflow({
    repository: claimingRepository,
    resourceProvider,
    storage,
    model,
    // Free-tier failure copy (Task 5): lets the worker's failure handler run
    // isFreeLlmPreset on the BASE model config; per-account runs override via
    // resolveAccountContext's llmConfig.
    llmConfig,
    ...language,
    ...quality,
    ...selection,
    storageParentDirectoryId: parents.tv,
    animeStorageParentDirectoryId: parents.anime,
    resolveAccountContext,
    onAuthErrorFreeze,
    mayStartRun,
    ...claimOption,
    ...runnerSubtitleRoot(repository),
  });
  if (type2.status !== "idle") {
    await pushNotificationsSince(repository, startedAt, { workflowRunId: type2.workflowRunId });
    return type2;
  }
  const series = await runQueuedSeriesInitialization({
    repository: claimingRepository,
    resourceProvider,
    storage,
    model,
    // Free-tier failure copy (Task 5): lets the worker's failure handler run
    // isFreeLlmPreset on the BASE model config; per-account runs override via
    // resolveAccountContext's llmConfig.
    llmConfig,
    ...language,
    ...quality,
    ...selection,
    storageParentDirectoryId: parents.tv,
    animeStorageParentDirectoryId: parents.anime,
    resolveAccountContext,
    onAuthErrorFreeze,
    mayStartRun,
    ...claimOption,
    ...runnerSubtitleRoot(repository),
  });
  if (series.status !== "idle") {
    await pushNotificationsSince(repository, startedAt, { workflowRunId: series.workflowRunId });
    return series;
  }
  const movie = await runQueuedMovieAcquisition({
    repository: claimingRepository,
    resourceProvider,
    storage,
    model,
    // Free-tier failure copy (Task 5): lets the worker's failure handler run
    // isFreeLlmPreset on the BASE model config; per-account runs override via
    // resolveAccountContext's llmConfig.
    llmConfig,
    ...language,
    ...quality,
    ...selection,
    moviesParentDirectoryId: parents.movies,
    resolveAccountContext,
    onAuthErrorFreeze,
    mayStartRun,
    ...claimOption,
    ...runnerSubtitleRoot(repository),
  });
  if (movie.status !== "idle") {
    await pushNotificationsSince(repository, startedAt, { workflowRunId: movie.workflowRunId });
    return movie;
  }
  const replace = await runQueuedReplaceRequest({
    repository: claimingRepository,
    resourceProvider,
    storage,
    model,
    // Free-tier failure copy (Task 5): lets the worker's failure handler run
    // isFreeLlmPreset on the BASE model config; per-account runs override via
    // resolveAccountContext's llmConfig.
    llmConfig,
    ...language,
    ...quality,
    ...selection,
    storageParentDirectoryId: parents.tv,
    animeStorageParentDirectoryId: parents.anime,
    moviesParentDirectoryId: parents.movies,
    resolveAccountContext,
    onAuthErrorFreeze,
    mayStartRun,
    ...claimOption,
    ...runnerSubtitleRoot(repository),
    // A work with 待换 episodes skips the patrol, where TMDB sync normally happens.
    ...syncOption(),
  });
  if (replace.status !== "idle") {
    await pushNotificationsSince(repository, startedAt, { workflowRunId: replace.workflowRunId });
    return replace;
  }
  if (!await mayExecute()) return { status: "idle" as const };
  // Leftover staging heals itself. No notification and no push — llmConfig is
  // still passed so a free-preset 429/5xx transient error triggers auto-requeue
  // instead of terminally failing the recovery run.
  return runQueuedStagingRecovery({
    repository: claimingRepository,
    resourceProvider,
    storage,
    model,
    llmConfig,
    ...language,
    ...quality,
    ...selection,
    resolveAccountContext,
    onAuthErrorFreeze,
    mayStartRun,
    ...claimOption,
    ...runnerSubtitleRoot(repository),
  });
}

/** The user's preferred subtitle language for acquisition search, or undefined
 *  when unset / "any" (agent searches broadly). */
export async function getPreferredLanguage(
  repository: { getSetting(key: string): Promise<string | null> },
): Promise<string | undefined> {
  const value = (await repository.getSetting(PREFERRED_LANGUAGE_SETTING_KEY))?.trim();
  // Explicit "不限" → no preference. Unset → the product default the Settings UI
  // shows as selected ("中文（默认）"), so a fresh install actually prefers Chinese
  // subtitles instead of silently searching broadly.
  if (value === "any") {
    return undefined;
  }
  return value || "中文";
}

export const PREFERRED_LANGUAGE_SETTING_KEY = "preferred_language";

export const QUALITY_PREFERENCE_SETTING_KEY = "quality_preference";

export const SELECTION_PREFERENCE_SETTING_KEY = "selection_preference";

export const MUSE_BRAIN_TOOLS_SETTING_KEY = "muse:brain:tools";

/**
 * Derive a fence-cleaned acquisition selection hint from the user's customized
 * Muse `TOOLS.md` (`muse:brain:tools`) when no explicit `selection_preference` is set.
 * Preserves any active `qualityPreference` ("high"/"medium") so Spaces HD Watch
 * continues to steer acquisition alongside the user's device/drive notes.
 */
export function deriveSelectionHintFromToolsBrain(
  raw: string | null | undefined,
  qualityPreference?: "high" | "medium",
): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  let content = raw;
  try {
    const parsed = JSON.parse(raw) as { content?: unknown };
    if (parsed && typeof parsed === "object" && typeof parsed.content === "string") {
      content = parsed.content;
    }
  } catch {
    // Plain legacy string fallback
  }
  const trimmed = content.replace(/\n{3,}/g, "\n\n").trim();
  if (!trimmed) return undefined;
  const prefix =
    qualityPreference === "high"
      ? "画质守候：优先选 4K / 2160p。\n"
      : qualityPreference === "medium"
        ? "画质守候：优先选 1080p。\n"
        : "";
  const cleaned = cleanSelectionPreferenceForPrompt(`${prefix}${trimmed}`);
  return cleaned || undefined;
}

export const PAUSED_AUTO_CHASE_SETTING_KEY = "patrol_paused_tv_ids";

/** Parse an account's non-destructively paused TV/anime auto-chase TMDB IDs.
 *  Shows in this list stay in the library & Emby untouched, while daily patrol skips them. */
export async function getPausedAutoChaseIds(repository: {
  getSetting(key: string): Promise<string | null>;
  getOwnSetting?: (key: string) => Promise<string | null>;
}): Promise<number[]> {
  const raw = repository.getOwnSetting
    ? await repository.getOwnSetting(PAUSED_AUTO_CHASE_SETTING_KEY)
    : await repository.getSetting(PAUSED_AUTO_CHASE_SETTING_KEY);
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    ).sort((a, b) => a - b);
  } catch {
    return [];
  }
}

export async function setPausedAutoChase(
  accountId: string,
  tmdbId: number,
  paused: boolean,
): Promise<number[]> {
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    throw new Error("无效的剧集编号");
  }
  const repository = getWorkflowRepository();
  const current = await getPausedAutoChaseIds(getAccountScopedSettings(accountId));
  const nextSet = new Set(current);
  if (paused) {
    nextSet.add(tmdbId);
  } else {
    nextSet.delete(tmdbId);
  }
  const next = Array.from(nextSet).sort((a, b) => a - b);
  await repository.setAccountSetting(accountId, PAUSED_AUTO_CHASE_SETTING_KEY, JSON.stringify(next));
  return next;
}

/** Read this account's raw saved selection_preference (own row first so an explicit ""
 *  is preserved and does not fall through to global settings; global app_settings is
 *  only consulted when the account has never written `selection_preference`). */
export async function readRawSelectionPreference(repository: {
  getSetting(key: string): Promise<string | null>;
  getOwnSetting?: (key: string) => Promise<string | null>;
}): Promise<string | null> {
  if (repository.getOwnSetting) {
    const own = await repository.getOwnSetting(SELECTION_PREFERENCE_SETTING_KEY);
    if (own !== null) return own;
  }
  return repository.getSetting(SELECTION_PREFERENCE_SETTING_KEY);
}

/** Effective runtime selection preference for an account, honoring explicit clear (""),
 *  legacy `quality_preference` ("high"/"medium"), and the shipped default template. */
export async function getSelectionPreference(repository: {
  getSetting(key: string): Promise<string | null>;
  getOwnSetting?: (key: string) => Promise<string | null>;
}): Promise<string | undefined> {
  const [savedSelection, legacyQuality] = await Promise.all([
    readRawSelectionPreference(repository),
    repository.getSetting(QUALITY_PREFERENCE_SETTING_KEY),
  ]);
  return resolveRuntimeSelectionPreference({ savedSelection, legacyQuality });
}

/** The user's acquisition quality preference, or undefined when 不限/unset
 *  (the default). undefined → inject NO quality guidance (coverage-only, current
 *  behavior). Only "high"/"medium" are honored; anything else (incl. the legacy
 *  "4K" value) is treated as 不限. */
export async function getQualityPreference(
  repository: { getSetting(key: string): Promise<string | null> },
): Promise<"high" | "medium" | undefined> {
  const value = (await repository.getSetting(QUALITY_PREFERENCE_SETTING_KEY))?.trim();
  return value === "high" || value === "medium" ? value : undefined;
}

export { LLM_BASE_URL_SETTING_KEY, LLM_API_KEY_SETTING_KEY, LLM_MODEL_ID_SETTING_KEY, LLM_KILO_KEY_BINDING_SETTING_KEY, kiloKeyBinding };

/** Probe and save accept a fresh key or reuse a credential already paired with
 * the exact same endpoint. Keyless mode takes precedence over both, including drafts. */
export function resolveLlmRequestApiKey(input: {
  baseURL: string;
  apiKey?: string;
  clearApiKey?: boolean;
  keylessKilo?: boolean;
  savedBaseURL?: string;
  savedApiKey?: string;
}): string {
  if (input.clearApiKey || input.keylessKilo || !input.baseURL) return "";
  return sanitizeLlmApiKey(input.apiKey ?? "") ||
    (sameLlmEndpoint(input.baseURL, input.savedBaseURL) ? sanitizeLlmApiKey(input.savedApiKey ?? "") : "");
}

export async function resolveLlmProbeApiKey(
  repository: ScopedSettingsReader,
  resolved: { baseURL?: string; apiKey?: string },
  baseURL: string,
  draft: { baseURL?: string; apiKey?: string; clearApiKey?: boolean; keylessKilo?: boolean },
): Promise<string> {
  const request = { ...draft, baseURL };
  const explicitKey = resolveLlmRequestApiKey(request);
  if (explicitKey || draft.clearApiKey || draft.keylessKilo) return explicitKey;

  // Without a draft URL, test the configuration runtime actually uses. A draft
  // URL would be saved as account-owned, so don't borrow an inherited key.
  let saved = resolved;
  if (draft.baseURL?.trim()) {
    const ownBaseURL = (await repository.getOwnSetting?.(LLM_BASE_URL_SETTING_KEY))?.trim();
    if (!sameLlmEndpoint(baseURL, ownBaseURL)) return "";
    const db = await getLlmConfig(repository);
    saved = {
      ...(db.baseURL ? { baseURL: db.baseURL } : {}),
      ...(db.apiKey ? { apiKey: db.apiKey } : {}),
    };
  }
  return resolveLlmRequestApiKey({
    ...request,
    ...(saved.baseURL ? { savedBaseURL: saved.baseURL } : {}),
    ...(saved.apiKey ? { savedApiKey: saved.apiKey } : {}),
  });
}

/** The user's configured OpenAI-compatible LLM (Settings → 影伴与隐私). Each field is
 *  undefined when unset/blank, so `getAgentModel` cleanly falls back to .env.
 *
 *  Security invariant (multi-user cross-origin isolation):
 *  When an account sets its OWN `llm_base_url`, its `apiKey` MUST come strictly from
 *  that same account's `llm_api_key` — NEVER borrowed from global `app_settings`. */
export async function getLlmConfig(
  repository: ScopedSettingsReader,
): Promise<{ baseURL: string | undefined; apiKey: string | undefined; modelId: string | undefined }> {
  const cinema = await repository.getCinemaModel?.();
  if (cinema && !cinema.host) return { baseURL: undefined, modelId: undefined, apiKey: undefined };
  const route = await repository.getModelRoute?.("default", false);
  if (route) {
    // Check this exact read before the legacy API drops custom headers.
    const hidden = sensitiveModelId(route.modelId ?? "", route.baseURL, route.apiKey, route.customHeaders);
    return { baseURL: route.baseURL, apiKey: route.apiKey, modelId: hidden ? undefined : route.modelId };
  }
  return readLegacyLlmConfig(repository);
}

async function readLegacyLlmConfig(repository: ScopedSettingsReader) {
  const readFrom = async (
    fn: (key: string) => Promise<string | null>,
    key: string,
  ): Promise<string | undefined> => {
    const value = (await fn(key))?.trim();
    return value ? value : undefined;
  };
  const invalidModel = { apiKey: undefined, modelId: undefined, invalidModel: true } as const;
  const pair = async (read: (key: string) => Promise<string | null>, baseURL?: string, modelId?: string) => {
    const apiKey = await readFrom(read, LLM_API_KEY_SETTING_KEY);
    // Do not carry an unsafe ID into the environment or free-preset tier.
    if (apiKey && modelId && echoesCredential(modelId, apiKey)) return { baseURL, ...invalidModel };
    if (!baseURL || !apiKey) return { baseURL, apiKey: undefined, modelId };
    const binding = await read(LLM_KILO_KEY_BINDING_SETTING_KEY);
    const boundToKilo = Boolean(binding && binding === kiloKeyBinding(apiKey));
    const bound = boundToKilo === sameLlmOrigin(baseURL, FREE_LLM_PRESET.baseURL);
    return { baseURL, apiKey: bound ? apiKey : undefined, modelId };
  };
  if (repository.getOwnSetting) {
    const readOwn = (key: string) => repository.getOwnSetting!(key);
    const [ownBaseURL, ownModelId] = await Promise.all([
      readFrom(readOwn, LLM_BASE_URL_SETTING_KEY),
      readFrom(readOwn, LLM_MODEL_ID_SETTING_KEY),
    ]);
    const readGlobal = (key: string) => repository.getGlobalSetting
      ? repository.getGlobalSetting(key)
      : repository.getSetting(key);
    const baseURL = ownBaseURL ?? await readFrom(readGlobal, LLM_BASE_URL_SETTING_KEY);
    const modelId = ownModelId ?? await readFrom(readGlobal, LLM_MODEL_ID_SETTING_KEY);
    // An ID may be inherited independently of the endpoint. Validate its
    // original tier before checking the credential bound to the actual URL.
    if (modelId && Boolean(ownBaseURL) !== Boolean(ownModelId)) {
      const source = ownModelId ? readOwn : readGlobal;
      const key = await readFrom(source, LLM_API_KEY_SETTING_KEY);
      if (echoesCredential(modelId, key ?? "")) return { baseURL, ...invalidModel };
    }
    return pair(ownBaseURL ? readOwn : readGlobal, baseURL, modelId);
  }
  const read = (key: string) => repository.getSetting(key);
  const baseURL = await readFrom(read, LLM_BASE_URL_SETTING_KEY);
  return pair(read, baseURL, await readFrom(read, LLM_MODEL_ID_SETTING_KEY));
}

/**
 * The model the SEARCH BOX uses to interpret a description. It is the account's
 * own configured model (Settings → AI 模型), and consciously NOT the shipped
 * free preset: the free pool is a shared, rate-limited courtesy meant for
 * acquisitions, so a typed description must not burn it. Returns null when the
 * account configured nothing of its own — the search then stays keyword-only.
 */
export async function getAgentModelForSearch(
  repository: ScopedSettingsReader,
): Promise<LanguageModel | null> {
  // Never resolve a standby fallback for typed search: a paid primary hitting
  // 429 must not burn the shared Kilo free pool.
  const resolved = await resolveAgentModelConfig(repository, "acquire", process.env, false);
  // "free-preset" = the account configured nothing of its own. The shipped free
  // pool is a shared, rate-limited courtesy for acquisitions; a typed
  // description must not spend it (and after the「换回免费模型」button the
  // effective values ARE the preset even though the source reads "db").
  if (resolved.source === "free-preset" || isFreeLlmPreset(resolved)) return null;
  if (llmConfigError(resolved)) return null;
  const isOwner = resolved.source !== "synced";
  try {
    return createAgentModel({
      ...resolved,
      ssrfPolicy: {
        blockPrivateAndLoopback: !isOwner,
        requireHttps: !isOwner,
      },
    });
  } catch {
    return null;
  }
}

/**
 * Web search for the acquisition agent, always available. When the account's
 * configured LLM endpoint is DeepSeek's own API we search with THEIR engine and
 * THEIR key (they already pay for it); otherwise the keyless anonymous provider
 * is used. Never carries a key toward a third party: `resolveAgentModelConfig`
 * drops the key whenever the effective config is the free preset.
 */
export async function resolveTitleResearchOptions(
  repository: { getSetting(key: string): Promise<string | null> },
): Promise<{ web: { llmBaseURL?: string; llmApiKey?: string } }> {
  return titleResearchOptions(await resolveAgentModelConfig(repository, "acquire", process.env, false));
}

function titleResearchOptions(resolved: ResolvedAgentModel) {
  return {
    web: {
      ...(resolved.baseURL === undefined ? {} : { llmBaseURL: resolved.baseURL }),
      ...(resolved.apiKey === undefined ? {} : { llmApiKey: resolved.apiKey }),
    },
  };
}

export const TMDB_API_KEY_SETTING_KEY = "tmdb_api_key";

export const ASSRT_TOKEN_SETTING_KEY = "assrt_token";
export const SUBDL_API_KEY_SETTING_KEY = "subdl_api_key";

/** The user's assrt.net subtitle API token (Settings → 字幕来源). Undefined when
 *  unset/blank → the orchestrator skips assrt unless another source is active. */
export async function getAssrtToken(
  repository: { getSetting(key: string): Promise<string | null> },
): Promise<string | undefined> {
  const value = (await repository.getSetting(ASSRT_TOKEN_SETTING_KEY))?.trim();
  return value ? value : undefined;
}

/** Optional SubDL official free REST API key (Settings → 字幕来源). */
export async function getSubdlApiKey(
  repository: { getSetting(key: string): Promise<string | null> },
): Promise<string | undefined> {
  const value = (await repository.getSetting(SUBDL_API_KEY_SETTING_KEY))?.trim();
  return value ? value : undefined;
}

/** Combined account-scoped configuration for optional subtitle sources. */
export async function getAccountSubtitleConfig(
  settings: ScopedSettingsReader,
  repository?: WorkflowRepository,
  mode: "use" | "inspect" = "use",
): Promise<SubtitleProviderConfig> {
  const accountId = settings.accountId;
  const [assrtToken, subdlApiKey] = await Promise.all([getAssrtToken(settings), getSubdlApiKey(settings)]);
  const config: SubtitleProviderConfig = {
    ...(assrtToken ? { assrtToken } : {}),
    ...(subdlApiKey ? { subdlApiKey } : {}),
  };
  if (!accountId || accountId === UNAUTHENTICATED_ACCOUNT_ID) return config;
  try {
    const repo = repository ?? getWorkflowRepository();
    const supportsSubtitles = (item: Awaited<ReturnType<typeof listConnectorsForUi>>[number]) => item.manifest.capabilities.subtitles === "text-v1";
    // Detail reads and capability announcements must not mint tickets or
    // write connector health just because someone opened the subtitle panel.
    if (mode === "inspect") {
      const bindings = await readConnectorBindings(repo, accountId, item => item.enabled && supportsSubtitles(item));
      return { ...config, connectors: bindings.filter(item => !missingSourceKey(item)).map(binding => subtitleOptions(binding)) };
    }
    const enabled = await loadEnabledConnectorsWithSecrets(repo, accountId, supportsSubtitles);
    if (enabled.length === 0) return config;
    const ticketSecret = await getOrCreateSubtitleTicketSecret(repo);
    return {
      ...config,
      connectors: enabled.map(binding => ({
        ...subtitleOptions(binding, { repo, accountId }), accountId, ticketSecret,
      })),
    };
  } catch (error) {
    if (mode === "inspect" && !assrtToken && !subdlApiKey) throw error;
    console.warn("[subtitles] could not load connector settings");
    return config;
  }
}

/** Author-deployed CF Worker that proxies TMDB with the author's key (KV-cached).
 *  env TMDB_PROXY_BASE_URL overrides it (e.g. a user who self-hosts the worker).
 *  Custom domain, NOT the *.workers.dev alias — several mainland ISPs block the
 *  whole workers.dev zone (#83), and this default is the ONLY metadata channel
 *  for a tokenless user. The workers.dev URL still serves older releases. */
export const DEFAULT_TMDB_PROXY_BASE_URL = "https://tmdb-proxy.mediaryscout.app";

/** Default TMDB image proxy base URL for Virtual Emby artwork (posters + backdrops).
 *  Routes through the author-hosted `workers/tmdb-proxy` `/img/t/p` binary passthrough so
 *  mainland Emby players (Infuse / 网易爆米花 / Yamby / AfuseKt) load posters reliably
 *  without hitting GFW-blocked `image.tmdb.org`. Override via `TMDB_IMAGE_BASE_URL` (full
 *  image base) or `TMDB_PROXY_BASE_URL` (self-hosted worker origin). */
export function getVirtualEmbyTmdbImageBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = env.TMDB_IMAGE_BASE_URL?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }
  const proxyBase = (env.TMDB_PROXY_BASE_URL?.trim() || DEFAULT_TMDB_PROXY_BASE_URL).replace(/\/+$/, "");
  return `${proxyBase}/img/t/p`;
}

const globalForImageCache = globalThis as typeof globalThis & {
  __mediaryLocalTmdbImageCache?: {
    cache: LocalTmdbImageCache;
    rootDir: string;
    signal: AbortSignal | undefined;
  };
};

/** Shared singleton persistent-volume TMDB image cache used by `/api/tmdb-image` and
 *  Virtual Emby `/Items/{id}/Images/{type}` (direct-first with 10-min GFW cooldown,
 *  falling back to `tmdb-proxy` once and storing permanently in `/app/data/image-cache/`). */
export function getLocalTmdbImageCache(env: NodeJS.ProcessEnv = process.env): LocalTmdbImageCache {
  const mounted = managedFor(repository);
  const directory = mounted?.activeDirectory;
  const signal = mounted?.signal;
  const rootDir = resolveLocalImageCacheRootDir(directory ? { ...env, MEDIA_TRACK_DATA_DIR: directory } : env);
  const cached = globalForImageCache.__mediaryLocalTmdbImageCache;
  if (cached && cached.rootDir === rootDir && cached.signal === signal) {
    return cached.cache;
  }
  const explicit = env.TMDB_IMAGE_BASE_URL?.trim();
  const proxyBase = (env.TMDB_PROXY_BASE_URL?.trim() || DEFAULT_TMDB_PROXY_BASE_URL).replace(/\/+$/, "");
  const entry = {
    rootDir,
    signal,
    cache: new LocalTmdbImageCache({
      rootDir,
      ...(signal ? { signal } : {}),
      maxBytes: resolveLocalImageCacheMaxBytes(env),
      proxyBaseOrigin: proxyBase,
      ...(explicit ? { explicitImageBaseUrl: explicit } : {}),
    }),
  };
  globalForImageCache.__mediaryLocalTmdbImageCache = entry;
  return entry.cache;
}

/** Ordered TMDB access channels: user's own key (direct) → env token (direct) →
 *  the proxy Worker (always last, no token — the Worker injects the author's).
 *  Each HTTP call tries them in order; a dead user key falls through to the proxy. */
export async function getTmdbAccesses(
  repository: { getSetting(key: string): Promise<string | null> },
  env: NodeJS.ProcessEnv = process.env,
): Promise<TmdbAccess[]> {
  const accesses: TmdbAccess[] = [];
  const userKey = (await repository.getSetting(TMDB_API_KEY_SETTING_KEY))?.trim();
  if (userKey) {
    accesses.push({ baseURL: TMDB_DIRECT_BASE_URL, readToken: userKey });
  }
  const envToken = env.TMDB_READ_TOKEN?.trim();
  if (envToken) {
    accesses.push({ baseURL: TMDB_DIRECT_BASE_URL, readToken: envToken });
  }
  const proxyBase = env.TMDB_PROXY_BASE_URL?.trim() || DEFAULT_TMDB_PROXY_BASE_URL;
  accesses.push({ baseURL: proxyBase });
  return accesses;
}

export { resolveIsDesktop };

export const LEGACY_DISCOVERY_HINT_DISMISSED_KEY = "discovery:v1:legacy_hint_dismissed";

function parseV1UpgradedAt(raw: string | null): number | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "string") {
      const ts = Date.parse(parsed);
      return Number.isFinite(ts) ? ts : null;
    }
    if (parsed && typeof parsed === "object" && "upgradedAt" in parsed &&
        typeof (parsed as { upgradedAt?: unknown }).upgradedAt === "string") {
      const ts = Date.parse((parsed as { upgradedAt: string }).upgradedAt);
      return Number.isFinite(ts) ? ts : null;
    }
    return null;
  } catch {
    const ts = Date.parse(raw);
    return Number.isFinite(ts) ? ts : null;
  }
}

/** Migration UI only. Legacy settings no longer configure any provider. */
export async function hasLegacyDiscoveryConfigHint(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ hasDbLegacy: boolean; hasEnvLegacy: boolean; upgradedFromV1?: true }> {
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID) return { hasDbLegacy: false, hasEnvLegacy: false };
  const repo = getWorkflowRepository();
  if (await repo.getAccountSetting(accountId, LEGACY_DISCOVERY_HINT_DISMISSED_KEY) === "1") {
    return { hasDbLegacy: false, hasEnvLegacy: false };
  }
  // The old compose injected the address itself. Upgrading the stack removes
  // that environment variable without ever leaving a user setting behind.
  const [upgrade, account, ...values] = await Promise.all([
    repo.getSetting("mediary_v2_upgraded_from_v1"),
    repo.getAccountById(accountId),
    ...LEGACY_DISCOVERY_CONFIG_KEYS.flatMap(key => [repo.getAccountSetting(accountId, key), repo.getSetting(key)]),
  ]);
  const upgradedAtMs = parseV1UpgradedAt(upgrade);
  const accountCreatedAtMs = account?.createdAt ? Date.parse(account.createdAt) : Number.NaN;
  const createdAfterUpgrade = upgradedAtMs !== null && Number.isFinite(accountCreatedAtMs) && accountCreatedAtMs > upgradedAtMs;
  return {
    ...(upgrade && !createdAfterUpgrade && (await repo.listConnectedStorages(accountId)).length > 0 ? { upgradedFromV1: true } : {}),
    hasDbLegacy: values.some((value) => Boolean(value?.trim())),
    hasEnvLegacy: Boolean(env.PANSOU_BASE_URL?.trim() || env.HAISOU_API_KEY?.trim()),
  };
}

export const PROWLARR_BASE_URL_SETTING_KEY = "prowlarr_base_url";
export const PROWLARR_API_KEY_SETTING_KEY = "prowlarr_api_key";
export const PROWLARR_LAST_MATCH_SETTING_KEY = "discovery:v1:prowlarr_last_match";

/** Only an explicit settings check can retire a repair link. Never persist
 * its search term or associate a hit with a different service or key. */
export function prowlarrCheckFingerprint(baseURL: string, apiKey: string) {
  return createHash("sha256").update(JSON.stringify([baseURL, apiKey])).digest("hex");
}

type ParsedTierProwlarrKey =
  | { kind: "unset" }
  | { kind: "blank" }
  | { kind: "valid"; apiKey: string }
  | { kind: "rejected" };

// A reverse proxy can host several unrelated services on the same origin.
function sameProwlarrService(a: string, b: string): boolean {
  try { return normalizeDiscoveryBaseUrl(a) === normalizeDiscoveryBaseUrl(b); }
  catch { return false; }
}

function parseTierProwlarrKey(
  raw: string | null,
  baseURL: string | undefined,
  hasPairedTierUrl: boolean,
): ParsedTierProwlarrKey {
  if (raw === null) return { kind: "unset" };
  const value = raw.trim();
  if (!value) return { kind: "blank" };
  if (!baseURL) return { kind: "rejected" };
  // Legacy plain strings are only safe with a URL from their own settings tier.
  if (!(value.startsWith("{") || value.startsWith("["))) {
    return hasPairedTierUrl ? { kind: "valid", apiKey: value } : { kind: "rejected" };
  }
  try {
    const parsed = JSON.parse(value);
    if (parsed?.v === 1 && parsed.origin === new URL(baseURL).origin && typeof parsed.apiKey === "string") {
      if (parsed.baseURL !== undefined
        ? typeof parsed.baseURL !== "string" || !sameProwlarrService(baseURL, parsed.baseURL)
        : !hasPairedTierUrl) return { kind: "rejected" };
      const apiKey = parsed.apiKey.trim();
      return apiKey ? { kind: "valid", apiKey } : { kind: "blank" };
    }
  } catch { /* Malformed envelopes must never be used as raw API keys. */ }
  return { kind: "rejected" };
}

function readProwlarrApiKey(raw: string | null, baseURL: string | undefined, hasPairedDbUrl = true): string | undefined {
  const parsed = parseTierProwlarrKey(raw, baseURL, hasPairedDbUrl);
  return parsed.kind === "valid" ? parsed.apiKey : undefined;
}

function resolveSharedProwlarrConfig(
  dbUrl: string | undefined,
  rawDbKey: string | null,
  envUrl: string | undefined,
  envKey: string | undefined,
): { baseURL: string | undefined; apiKey: string | undefined } {
  const baseURL = dbUrl ?? envUrl;
  if (!baseURL) {
    return { baseURL: undefined, apiKey: undefined };
  }
  const dbKey = parseTierProwlarrKey(rawDbKey, baseURL, Boolean(dbUrl));
  if (dbKey.kind === "valid") {
    return { baseURL, apiKey: dbKey.apiKey };
  }
  const canBorrowEnvKey = !dbUrl || Boolean(envUrl && sameProwlarrService(dbUrl, envUrl));
  if (canBorrowEnvKey) {
    return { baseURL, apiKey: envKey };
  }
  return { baseURL, apiKey: undefined };
}

/** Write the URL and its path-bound credential as one transaction. */
export async function writeAccountProwlarrConfig(
  repository: WorkflowRepository,
  accountId: string,
  input: { baseURL?: string; apiKey?: string },
): Promise<{ endpointChanged: boolean; baseURL: string; apiKeySet: boolean }> {
  if (!repository.setAccountSettingsBatch) throw new Error("Atomic Prowlarr settings writes are not supported");
  const previousBaseURL = (await repository.getAccountSetting(accountId, PROWLARR_BASE_URL_SETTING_KEY))?.trim() ?? "";
  const next = input.baseURL ?? (previousBaseURL || (await getProwlarrConfig(getAccountScopedSettings(accountId, repository))).baseURL || "");
  const baseURL = next ? normalizeDiscoveryBaseUrl(next) : "";
  const endpointChanged = previousBaseURL !== baseURL && !sameProwlarrService(previousBaseURL, baseURL);
  const apiKey = input.apiKey ?? (!endpointChanged
    ? readProwlarrApiKey(await repository.getAccountSetting(accountId, PROWLARR_API_KEY_SETTING_KEY), previousBaseURL)
    : undefined);
  if (apiKey && !baseURL) throw new Error("请先填写 Prowlarr 地址。");
  await repository.setAccountSettingsBatch(accountId, [
    { key: PROWLARR_BASE_URL_SETTING_KEY, value: baseURL },
    { key: PROWLARR_API_KEY_SETTING_KEY, value: apiKey ? JSON.stringify({ v: 1, origin: new URL(baseURL).origin, baseURL, apiKey }) : "" },
  ]);
  return { endpointChanged, baseURL, apiKeySet: !!apiKey };
}

/** The user's configured Prowlarr indexer aggregator (Settings → 资源连接器).
 *  Each field undefined when unset/blank → getWorkerResourceProvider skips it.
 *
 *  Security invariant: an account-owned `prowlarr_base_url` NEVER inherits a global
 *  or `env.PROWLARR_API_KEY`. A global override can only use an environment
 *  key for the same canonical service URL, including its path. */
export async function getProwlarrConfig(
  repository: ScopedSettingsReader,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ baseURL: string | undefined; apiKey: string | undefined }> {
  const envUrl = env.PROWLARR_BASE_URL?.trim() || undefined;
  const envKey = envUrl ? env.PROWLARR_API_KEY?.trim() || undefined : undefined;

  if (repository.getOwnSetting) {
    const rawOwnUrl = await repository.getOwnSetting(PROWLARR_BASE_URL_SETTING_KEY);
    const rawOwnKey = await repository.getOwnSetting(PROWLARR_API_KEY_SETTING_KEY);
    const ownUrl = rawOwnUrl?.trim() || undefined;
    if (ownUrl) return { baseURL: ownUrl, apiKey: readProwlarrApiKey(rawOwnKey, ownUrl) };
    const globalUrl = repository.getGlobalSetting
      ? (await repository.getGlobalSetting(PROWLARR_BASE_URL_SETTING_KEY))?.trim() || undefined
      : (await repository.getSetting(PROWLARR_BASE_URL_SETTING_KEY))?.trim() || undefined;
    const baseURL = globalUrl ?? envUrl;
    const ownKey = parseTierProwlarrKey(rawOwnKey, baseURL, false);
    if (ownKey.kind === "valid") return { baseURL, apiKey: ownKey.apiKey };
    if (ownKey.kind === "blank") return { baseURL, apiKey: undefined };
    const rawGlobalKey = repository.getGlobalSetting
      ? await repository.getGlobalSetting(PROWLARR_API_KEY_SETTING_KEY)
      : await repository.getSetting(PROWLARR_API_KEY_SETTING_KEY);
    return resolveSharedProwlarrConfig(globalUrl, rawGlobalKey, envUrl, envKey);
  }

  const dbUrl = (await repository.getSetting(PROWLARR_BASE_URL_SETTING_KEY))?.trim() || undefined;
  const rawDbKey = await repository.getSetting(PROWLARR_API_KEY_SETTING_KEY);
  return resolveSharedProwlarrConfig(dbUrl, rawDbKey, envUrl, envKey);
}

export function isFakeWorkflowAdapter(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveWorkflowSearchAdapter(env) === "fake";
}

/** Only explicit lookups/orders can use the public MCP. Never advertise it
 * as an installed connector, an unattended patrol source or a standby probe. */
export function canUseExaMcp(): boolean {
  return process.env.MEDIA_TRACK_EXA_MCP !== "0" && process.env.MEDIA_TRACK_PLATFORM_KIND !== "mobile" &&
    !isDemoMode() && !isFakeWorkflowAdapter();
}

export type DiscoveryEligibilityFailureCode =
  | "no_connector_configured"
  | "all_connectors_disabled"
  | "subtitle_only_connector"
  | "drive_channel_mismatch"
  | "drive_unavailable";

type DiscoveryEligibility =
  | { eligible: true; channels?: DiscoveryMediaChannel[] }
  | { eligible: false; code: DiscoveryEligibilityFailureCode; message: string };

type DiscoveryEligibilityRepository = Pick<WorkflowRepository, "getSetting" | "getAccountSetting" | "listConnectedStorages">;

function hasUsableLegacyEnv115(accountId: string, storages: readonly ConnectedStorage[], env: NodeJS.ProcessEnv): boolean {
  return accountId === DEFAULT_ACCOUNT_ID && storages.length === 0 && Boolean(env.PAN115_COOKIE?.trim()) &&
    Boolean(env.MEDIA_TRACK_115_TEST_ROOT_CID?.trim() || env.MEDIA_TRACK_115_WRITE_SCOPE_CIDS?.trim());
}

export async function resolveDiscoveryEligibility(
  repo: DiscoveryEligibilityRepository,
  accountId: string,
  options?: { targetStorageProvider?: string; expectedStorageId?: string | null; env?: NodeJS.ProcessEnv },
): Promise<DiscoveryEligibility> {
  const env = options?.env ?? process.env;
  if (isFakeWorkflowAdapter(env)) return { eligible: true };
  const storages = await repo.listConnectedStorages(accountId);
  const activeProviders = storages.filter((drive) => drive.status !== "frozen" && isRegisteredStorageProvider(drive.provider))
    .map((drive) => drive.provider);
  const pinned = options?.targetStorageProvider;
  const providers = pinned !== undefined ? activeProviders.filter((provider) => provider === pinned) : activeProviders;
  if (options?.expectedStorageId) {
    const workspace = storages.find((drive) => drive.id === options.expectedStorageId);
    if (!workspace || workspace.status === "frozen" || (env.MEDIA_TRACK_STORAGE_ADAPTER === "115" &&
      !hasUsableCredential(workspace.provider, workspace.payload))) return {
      eligible: false, code: "drive_unavailable", message: "网盘工作区不可用（未找到或暂时无法访问），请刷新后重试。",
    };
  } else if (!pinned && hasUsableLegacyEnv115(accountId, storages, env)) {
    providers.push("pan115");
  } else if (options?.expectedStorageId === null) {
    return { eligible: false, code: "drive_unavailable", message: NO_CONNECTED_DRIVE_MESSAGE };
  }
  if (providers.length === 0) return { eligible: false, code: "drive_unavailable", message: NO_CONNECTED_DRIVE_MESSAGE };
  const driveChannels = discoveryChannelsForStorageBrand(providers);
  const settings = getAccountScopedSettings(accountId, repo);
  const [connectors, prowlarr] = await Promise.all([
    listConnectorsForUi(repo, accountId), getProwlarrConfig(settings, env),
  ]);
  const enabled = connectors.filter((item) => item.enabled);
  const sourceChannels = new Set(enabled.flatMap((item) => installedCapabilities(item).media));
  if (prowlarr.baseURL && prowlarr.apiKey) sourceChannels.add("magnet");
  const channels = driveChannels.filter((channel) => sourceChannels.has(channel));
  if (channels.length > 0) return { eligible: true, channels };
  if (sourceChannels.size > 0) return {
    eligible: false, code: "drive_channel_mismatch",
    message: sourceChannels.size === 1 && sourceChannels.has("magnet")
      ? "当前已接入的搜索源仅提供磁力候选，但已连接的网盘不支持磁力离线转存；请前往「设置 → 网盘与片源」接入支持对应网盘分享链的资源连接器。"
      : "当前资源连接器不支持目标网盘的资源类型；请前往「设置 → 网盘与片源」添加兼容的连接器，或切换到支持的网盘。",
  };
  if (connectors.length > 0 && enabled.length === 0) return {
    eligible: false, code: "all_connectors_disabled",
    message: "资源连接器已全部停用，无法自动搜索片源；请前往「设置 → 网盘与片源」启用支持片源搜索的连接器。",
  };
  if (enabled.some((item) => item.manifest.capabilities.subtitles === "text-v1")) return {
    eligible: false, code: "subtitle_only_connector",
    message: "当前启用的资源连接器只提供字幕，无法自动搜索片源；请前往「设置 → 网盘与片源」添加支持片源搜索的连接器。",
  };
  return {
    eligible: false, code: "no_connector_configured",
    message: "尚未接入资源连接器，无法自动搜索片源；请先前往「设置 → 网盘与片源」添加资源连接器。",
  };
}

export const JEV_API_KEY_SETTING_KEY = "jev_api_key";
export const JEV_BASE_URL_SETTING_KEY = "jev_base_url";
export const JEV_PREFILTER_ENABLED_SETTING_KEY = "jev_prefilter_enabled";
/** "ok" after a successful save-time probe; anything else (absent/blank) = inactive.
 *  A failed probe refuses the save and leaves the previous state untouched, so
 *  "fail" is never written; runtime failures fail open per search (see
 *  SnapshotPrefilter.status) and are not recorded here (future: health badge). */
export const JEV_HEALTH_SETTING_KEY = "jev_health";
/** The model name the save-time probe answered with (e.g. "jev-1.13.0" direct,
 *  "typesafe/jev-1.13-20260917" via OpenRouter). Display only — the settings page
 *  shows it as a pill next to 生效中. Blank/absent → no pill; never invented. */
export const JEV_MODEL_SETTING_KEY = "jev_model";

/** Which (key, base URL) the "ok" above was probed with — see jevConfigFingerprint.
 *  Written together with health by 保存并测试, blanked by 清除. */
export const JEV_PROBED_FOR_SETTING_KEY = "jev_probed_for";

/** A short one-way fingerprint of the probed config. The raw key never goes into it
 *  in a recoverable form; 64 bits is plenty to notice a rotation. */
export function jevConfigFingerprint(apiKey: string, baseUrl: string): string {
  return createHash("sha256").update(`${apiKey.trim()}\n${baseUrl.trim()}`).digest("hex").slice(0, 16);
}

/** Where Jev settings are read from: a plain repository, or the account → global
 *  facade (getAccountScopedSettings), whose getOwnSetting tells the account's own rows
 *  apart from what it inherits. */
export interface JevSettingsSource {
  getSetting(key: string): Promise<string | null>;
  getOwnSetting?(key: string): Promise<string | null>;
}

export interface JevConfig {
  apiKey: string | undefined;
  baseUrl: string;
  enabled: boolean;
  health: string | undefined;
}

/** Jev candidate prefilter settings (Settings → AI 模型). DB wins over env;
 *  blank = unset. `enabled` is true only for the exact string "1".
 *  env JEV_API_KEY / JEV_BASE_URL only supply the key/url; activation still
 *  requires a successful 保存并测试 (which writes enabled/health) — an env-only
 *  deployment activates by saving the form with the key left blank. */
export async function getJevConfig(
  repository: JevSettingsSource,
  env: NodeJS.ProcessEnv = process.env,
): Promise<JevConfig> {
  const read = async (key: string, envKey: string): Promise<string | undefined> => {
    const dbValue = (await repository.getSetting(key))?.trim();
    if (dbValue) return dbValue;
    const envValue = env[envKey]?.trim();
    return envValue ? envValue : undefined;
  };
  const apiKey = await read(JEV_API_KEY_SETTING_KEY, "JEV_API_KEY");
  const baseUrl = (await read(JEV_BASE_URL_SETTING_KEY, "JEV_BASE_URL")) ?? DEFAULT_JEV_BASE_URL;
  const health = (await repository.getSetting(JEV_HEALTH_SETTING_KEY))?.trim() || undefined;
  // A verdict only covers the config it was probed with. When the effective key or URL
  // has moved since (an env JEV_API_KEY rotated, an operator changed the global URL),
  // "ok" would keep the prefilter "active" while every real search fails open without
  // a word — so it reads as untested until the next 保存并测试. Rows saved before the
  // fingerprint existed carry none and keep their verdict: an upgrade must not switch
  // the prefilter off silently.
  const probedFor = (await repository.getSetting(JEV_PROBED_FOR_SETTING_KEY))?.trim();
  const stale = Boolean(probedFor) && probedFor !== jevConfigFingerprint(apiKey ?? "", baseUrl);
  // A URL the account chose carries the account's OWN key or nothing. With the key
  // inherited from the instance (global row or env), an account-level URL would send
  // the shared key to a host of the account's choosing on every search (multi-user);
  // it reads as untested instead, so no call is ever made. 保存并测试 refuses to
  // create this state; this covers rows it did not write.
  const ownUrl = (await repository.getOwnSetting?.(JEV_BASE_URL_SETTING_KEY))?.trim();
  const ownKey = (await repository.getOwnSetting?.(JEV_API_KEY_SETTING_KEY))?.trim();
  const borrowedKeyAtOwnUrl = Boolean(ownUrl) && !ownKey;
  return {
    apiKey: borrowedKeyAtOwnUrl ? "" : apiKey,
    baseUrl,
    enabled: ((await repository.getSetting(JEV_PREFILTER_ENABLED_SETTING_KEY))?.trim() ?? "") === "1",
    health: stale || borrowedKeyAtOwnUrl ? undefined : health,
  };
}

/** The account's OWN Jev base-URL override, for the settings input. Deliberately NOT
 *  read through the account → global facade: prefilling a global (or env) value would
 *  be saved straight back into the account row on the next 保存, freezing today's
 *  endpoint and shadowing later operator / env changes. Blank = no override. */
export async function getJevBaseUrlOverride(
  accountId: string,
  repo: Pick<WorkflowRepository, "getAccountSetting"> = getWorkflowRepository(),
): Promise<string> {
  return (await repo.getAccountSetting(accountId, JEV_BASE_URL_SETTING_KEY))?.trim() ?? "";
}

/** Where a BLANK account Base URL resolves: the instance-wide (global) row → env
 *  JEV_BASE_URL → the OpenRouter default. 保存并测试 probes this when the field is left
 *  blank, and the settings input shows it as the placeholder — one rule, so the page
 *  can never promise an endpoint other than the one that will be called. */
export async function getJevInheritedBaseUrl(
  repo: Pick<WorkflowRepository, "getSetting"> = getWorkflowRepository(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const global = (await repo.getSetting(JEV_BASE_URL_SETTING_KEY))?.trim();
  if (global) return global;
  return env.JEV_BASE_URL?.trim() || DEFAULT_JEV_BASE_URL;
}

/** The go/no-go, on an already-read config: key set AND enabled AND the last
 *  probe succeeded. The settings page and resolveJevJudge share this one rule. */
export function isJevPrefilterActive(cfg: JevConfig): boolean {
  return Boolean(cfg.apiKey) && cfg.enabled && cfg.health === "ok";
}

/** The ONE place that decides whether the prefilter is active. Anything short of
 *  key + enabled + healthy → undefined → the orchestrator uses the bare provider
 *  (zero Jev calls, zero prompt change). */
export async function resolveJevJudge(
  repository: JevSettingsSource,
  env: NodeJS.ProcessEnv = process.env,
): Promise<JevJudge | undefined> {
  const cfg = await getJevConfig(repository, env);
  if (!isJevPrefilterActive(cfg) || !cfg.apiKey) return undefined;
  return createJevJudge({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
}

export const DAILY_SWEEP_TIME_SETTING_KEY = "daily_sweep_time";

/** The configured daily-sweep time as "HH:MM" (Beijing), or the default
 *  when unset/malformed. Legacy single-value key — kept as the migration
 *  fallback for getDailySweepTimes. */
export async function getDailySweepTime(
  repository: { getSetting(key: string): Promise<string | null> },
): Promise<string> {
  const value = (await repository.getSetting(DAILY_SWEEP_TIME_SETTING_KEY))?.trim();
  // 范围校验（不只是格式）：99:99 之类脏值当默认处理，否则 slot 永远到不了点。
  return value && HHMM_RE.test(value) ? value : DEFAULT_DAILY_SWEEP_TIME;
}

export const MAX_DAILY_SWEEP_TIMES = 6;

export const DEFAULT_PATROL_CONCURRENCY = 1;
export const MAX_PATROL_CONCURRENCY = 5;

/** 同时处理几部作品（1~5，默认 1 = 逐部），巡检和手动获取共用。同一块网盘上的作品始终逐部跑。 */
export async function getPatrolConcurrency(
  repository: { getSetting(key: string): Promise<string | null> },
): Promise<number> {
  const value = Number((await repository.getSetting(PATROL_CONCURRENCY_SETTING_KEY))?.trim());
  return Number.isInteger(value) && value >= 1 && value <= MAX_PATROL_CONCURRENCY ? value : DEFAULT_PATROL_CONCURRENCY;
}

/** The in-process worker's limit on queued runs going at once (same setting as the patrol). */
export async function getWorkerConcurrency(): Promise<number> {
  return getPatrolConcurrency(getWorkflowRepository());
}

/**
 * 巡检时间点列表（北京 "HH:MM"，升序去重，1~6 个）。读取顺序：
 * daily_sweep_times(JSON 数组) → legacy daily_sweep_time 单值 → 默认 ["06:00"]。
 */
export async function getDailySweepTimes(
  repository: { getSetting(key: string): Promise<string | null> },
): Promise<string[]> {
  const raw = (await repository.getSetting(DAILY_SWEEP_TIMES_SETTING_KEY))?.trim();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const valid = [...new Set(parsed.filter((t): t is string => typeof t === "string" && HHMM_RE.test(t)))]
          .sort()
          .slice(0, MAX_DAILY_SWEEP_TIMES);
        if (valid.length > 0) return valid;
      }
    } catch {
      // 烂 JSON 走回退
    }
  }
  return [await getDailySweepTime(repository)];
}

function parseMovieCandidateId(candidateId: string): number | null {
  const match = /^tmdb_movie_(\d+)$/.exec(candidateId);
  return match ? Number(match[1]) : null;
}

export async function movieTargetFromTmdbId(
  tmdbId: number,
  accountIdOverride?: string,
  repository?: WorkflowRepository,
  options?: { signal?: AbortSignal | undefined },
): Promise<{ title: MediaTitle; keyword: string } | null> {
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb") {
    const effectiveAccountId =
      accountIdOverride && accountIdOverride !== "acct_unauthenticated"
        ? accountIdOverride
        : await getCurrentAccountId();
    return prepareMovieTarget({
      tmdbId,
      qualityPreference: defaultQuality(),
      metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(getAccountScopedSettings(effectiveAccountId, repository))),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  }
  const candidate = findDemoCandidateByTmdbId(tmdbId);
  if (!candidate || candidate.mediaType !== "movie") {
    return null;
  }
  const title: MediaTitle = {
    id: `tmdb_movie_${candidate.tmdbId}`,
    tmdbId: candidate.tmdbId,
    type: "movie",
    title: candidate.title,
    originalTitle: candidate.originalTitle,
    year: candidate.year,
    releaseDate: candidate.releaseDate ?? null,
    aliases:
      candidate.originalTitle && candidate.originalTitle !== candidate.title ? [candidate.originalTitle] : [],
    posterPath: candidate.posterPath,
    backdropPath: candidate.backdropPath,
    overview: candidate.overview,
  };
  return { title, keyword: candidate.title };
}

export type CandidateReserveRequestResult =
  | { status: "reserved" | "already_running" | "already_tracked"; trackedSeasonId: string }
  | { status: "unsupported"; message: string };

/**
 * 预定 an unreleased film: track it (carrying its release date) WITHOUT running
 * the agent. The daily patrol's air-time gate acquires it once it releases.
 * Movies only (TV/anime have no reserve concept).
 */
export async function reserveCandidate(
  candidateId: string,
  connectedStorageId?: string | null,
): Promise<CandidateReserveRequestResult> {
  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    return {
      status: "unsupported",
      message: error instanceof Error ? error.message : "未登录，无法预定。",
    };
  }
  const movieTmdbId = parseMovieCandidateId(candidateId);
  if (movieTmdbId === null) {
    return { status: "unsupported", message: "只有电影可以预定。" };
  }
  const movie = await movieTargetFromTmdbId(movieTmdbId);
  if (!movie) {
    return { status: "unsupported", message: "无法获取该电影的信息。" };
  }
  const workspace = await resolveQueueStorage(accountId, connectedStorageId);
  if (workspace.unknown) {
    return { status: "unsupported", message: "网盘工作区不可用（未找到或暂时无法访问），请刷新后重试。" };
  }
  if (workspace.frozen) {
    return { status: "unsupported", message: frozenDriveMessage(workspace.provider, "预定") };
  }
  const request = await reserveMovie({
    title: movie.title,
    repository: getWorkflowRepository(),
    accountId,
    connectedStorageId: workspace.id,
  });
  return { status: request.status, trackedSeasonId: `${movie.title.id}_movie` };
}

/**
 * Outbound push rides on the feed: whatever notifications a run persisted
 * are delivered to every user-configured channel (DB config > env). Delivery
 * failures are logged, never thrown — the run already succeeded.
 */
export async function pushNotificationsSince(
  targetRepository: WorkflowRepository,
  sinceIso: string,
  /** The sweep always sends its digest; a queue drain (a patrol-queued replace run)
   *  skips one that would only say nothing changed (see scheduledDigestItems).
   *  `workflowRunId`: push only that run's notifications (its own record or its
   *  per-season ones). A queued run passes its own id, since other runs going beside
   *  it write notifications in the same window and each pushes its own when it finishes. */
  opts: { sweep?: boolean; workflowRunId?: string; now?: Date } = {},
): Promise<void> {
  try {
    // Cross-account: the drain/sweep may have completed runs for several accounts.
    // Each notification is tagged with its owning account so it goes to THAT
    // user's channels (push config resolved per-account: account → global → env).
    // since is applied in the repository BEFORE the limit so a large sweep's
    // earliest notifications are not crowded out by newer already_current noise.
    // Cap is high enough for a full patrol of a large library; still bounded.
    const recent = (
      await targetRepository.listRecentNotificationsWithAccount({
        since: sinceIso,
        limit: 10_000,
      })
    ).filter(
      (entry) =>
        opts.workflowRunId === undefined || isRunOrItsSeasonRecord(entry.notification.workflowRunId, opts.workflowRunId),
    );
    if (recent.length === 0) {
      return;
    }

    type RecentEntry = { connectedStorageId: string | null; notification: NotificationEvent };
    const byAccount = new Map<string, RecentEntry[]>();
    for (const { accountId, connectedStorageId, notification } of recent) {
      const list = byAccount.get(accountId) ?? [];
      list.push({ connectedStorageId, notification });
      byAccount.set(accountId, list);
    }

    for (const [accountId, entries] of byAccount) {
      const settings = getAccountScopedSettings(accountId, targetRepository);
      const isOwner = await isAccountOwner(accountId, targetRepository);
      const pushFetchImpl = createPinnedEndpointFetch({
        requireHttps: !isOwner,
        blockPrivateAndLoopback: !isOwner,
        streamResponse: true,
        maxResponseBytes: PUSH_RECEIPT_MAX_BYTES,
      });
      const proactivePolicy = parseProactivePolicy(
        await settings.getSetting(MUSE_PROACTIVE_SETTING_KEY).catch(() => null),
      );
      const pushNow = opts.now ?? new Date();
      // Source-drive tags: only when this account has ≥2 drives mounted (else the
      // map is empty and no message carries a source). Resolution is null/unknown
      // safe (legacy run or unbound drive → that entry is simply not tagged).
      const drives = await targetRepository.listConnectedStorages(accountId);
      const sourceLabels = resolveDriveSourceLabels(entries, drives);

      const notifications = entries.map((entry) => entry.notification);
      // A scheduled sweep touches many shows; collapse this account's into ONE
      // digest. User-triggered events AND urgent drive-offline alerts (even if raised
      // during a scheduled patrol) stay individual so quiet hours never swallow an
      // urgent account-action notice into a suppressed daily digest.
      const nonUrgentNotifications = notifications.filter(
        (notification) => !isUrgentAccountActionNotice(notification),
      );
      const scheduled = scheduledDigestItems(nonUrgentNotifications, {
        skipIfOnlyRoutine: opts.sweep !== true,
      }).filter((item) => !matchesProactiveMutedKeyword(proactivePolicy, item));
      const individual = notifications.filter(
        (notification) =>
          notification.trigger !== "scheduled" || isUrgentAccountActionNotice(notification),
      );

      for (const notification of individual) {
        const policyDecision = evaluateProactiveNotificationPolicy({
          policy: proactivePolicy,
          notification,
          now: pushNow,
        });
        if (!policyDecision.allow) {
          console.log(
            `[media-track] outbound push suppressed by PROACTIVE.md (${policyDecision.reason}) for ${notification.id}`,
          );
          continue;
        }
        const sourceLabel = sourceLabels.get(notification.id);
        try {
          await sendPushNotifications({
            repository: settings,
            notification,
            fetchImpl: pushFetchImpl,
            ...(sourceLabel ? { sourceLabel } : {}),
          });
        } catch (error) {
          console.error(
            `[media-track] push for ${notification.id} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (scheduled.length > 0) {
        const changed = scheduled.filter(
          (notification) => notification.kind !== "already_current" && notification.report !== undefined,
        );
        const singleReport = changed.length === 1 ? changed[0]!.report : undefined;
        const linkPath =
          singleReport?.tmdbId !== undefined ? `/show/${singleReport.tmdbId}` : "/notifications";
        const digest: NotificationEvent = {
          id: `digest_${accountId}_${sinceIso}`,
          workflowRunId: scheduled[0]!.workflowRunId,
          kind: "daily_digest",
          title: "巡影 · 每日巡检",
          body: formatDailyDigestPushText(scheduled, { sourceLabelById: sourceLabels }),
          createdAt: new Date().toISOString(),
          trigger: "scheduled",
        };
        const digestDecision = evaluateProactiveNotificationPolicy({
          policy: proactivePolicy,
          notification: digest,
          now: pushNow,
        });
        if (!digestDecision.allow) {
          console.log(
            `[media-track] outbound digest push suppressed by PROACTIVE.md (${digestDecision.reason}) for ${accountId}`,
          );
        } else {
          try {
            await sendPushNotifications({
              repository: settings,
              notification: digest,
              fetchImpl: pushFetchImpl,
              linkPath,
              ...(singleReport?.posterPath ? { posterPath: singleReport.posterPath } : {}),
            });
          } catch (error) {
            console.error(
              `[media-track] digest push failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }

      // Issue #373: trigger library scan on configured media servers (Emby / Jellyfin /
      // Plex / custom webhook) ONLY when real files landed this run/sweep, coalesced
      // once per account. DETACHED on purpose: the configured settle delay (up to
      // 120 s) plus HTTP timeouts must never stall run finalization or the sweep.
      const landedItems = extractLandedMediaEvents(notifications);
      if (landedItems.length > 0) {
        void refreshConfiguredMediaServers({ repository: settings, items: landedItems })
          .then((refreshSummary) => {
            if (refreshSummary.refreshed.length > 0) {
              console.log(
                `[media-server] refreshed ${refreshSummary.refreshed.join(", ")} for ${landedItems.length} landed item(s)`,
              );
            }
            for (const fail of refreshSummary.failures) {
              console.error(`[media-server] refresh ${fail.server} failed: ${fail.error}`);
            }
          })
          .catch((error: unknown) => {
            console.error(
              `[media-server] refresh dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      }
    }
  } catch (error) {
    console.error(`[media-track] notification push batch failed: ${String(error)}`);
  }
}

export async function queueCandidateSeries(candidateId: string, connectedStorageId?: string | null,
  accountIdOverride?: string, details?: OrderDetails): Promise<CandidateTrackingRequestResult> {
  const accountId = await queueAccount(accountIdOverride);
  if (!accountId) return { status: "unsupported", message: "未登录，无法获取。" };
  const order = candidateOrder(candidateId, "series", details);
  return routeMediarySyncAcquisition({ accountId, ...(connectedStorageId !== undefined ? { storageId: connectedStorageId } : {}),
    prepare: () => order, runLocal: () => withTitleIntent(getWorkflowRepository(), accountId, order?.target, details?.note,
      () => queueCandidateSeriesLocal(candidateId, connectedStorageId, accountId)) });
}

export async function queueCandidateSeriesLocal(candidateId: string, connectedStorageId: string | null | undefined,
  accountId: string): Promise<LocalTrackingRequestResult> {
  const parsed = parseSeriesCandidateId(candidateId);
  if (!parsed) return { status: "unsupported", message: "暂时只支持剧集的全剧获取。" };
  const llmError = await acquireLlmPreflightError(accountId);
  if (llmError) return { status: "unsupported", code: "llm_not_configured", message: llmError };
  const pinnedStorage = Boolean(connectedStorageId && connectedStorageId.trim());
  const workspace = await resolveQueueStorage(accountId, connectedStorageId);
  const discoveryBlock = await checkQueueDiscovery(getWorkflowRepository(), accountId, workspace, connectedStorageId);
  if (discoveryBlock) return discoveryBlock;
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb") {
    const target = await prepareSeriesTarget({
      tmdbId: parsed.tmdbId,
      qualityPreference: defaultQuality(),
      metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(getAccountScopedSettings(accountId))),
    });
    const request = await queueSeriesInitialization({
      title: target.title,
      seasons: target.seasons,
      keyword: target.keyword,
      repository: getWorkflowRepository(),
      accountId,
      connectedStorageId: workspace.id,
      ...(pinnedStorage ? { pinnedStorage: true } : {}),
    });
    return {
      status: request.status === "queued" ? "queued" : request.status,
      workflowRunId: request.workflowRunId,
      trackedSeasonId: `${target.title.id}_s${target.seasons[0]?.seasonNumber ?? 1}`,
    };
  }

  const candidate = findDemoCandidateById(candidateId) ?? findDemoCandidateByTmdbId(parsed.tmdbId);
  if (!candidate || candidate.mediaType !== "tv") {
    return { status: "unsupported", message: "暂时只支持剧集的全剧获取。" };
  }
  const request = await queueSeriesInitialization({
    title: {
      id: `tmdb_tv_${candidate.tmdbId}`,
      tmdbId: candidate.tmdbId,
      type: "tv",
      title: candidate.title,
      originalTitle: candidate.originalTitle,
      year: candidate.year,
      aliases:
        candidate.originalTitle && candidate.originalTitle !== candidate.title ? [candidate.originalTitle] : [],
    },
    seasons: candidate.seasons.map((season) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.episodeCount,
      latestAiredEpisode: season.latestAiredEpisode,
    })),
    keyword: candidate.title.trim(), // quality NEVER in the keyword (search-methodology law)
    repository: getWorkflowRepository(),
    accountId,
    connectedStorageId: workspace.id,
    ...(pinnedStorage ? { pinnedStorage: true } : {}),
  });
  return {
    status: request.status === "queued" ? "queued" : request.status,
    workflowRunId: request.workflowRunId,
    trackedSeasonId: `tmdb_tv_${candidate.tmdbId}_s1`,
  };
}

/** Legacy 单日一次闸的 key——仅供升级迁移读，不再写入。 */
export const LAST_SWEEP_DATE_SETTING_KEY = "last_sweep_date";
export const LAST_SWEEP_CLAIMS_SETTING_KEY = "last_sweep_claims";
export const LAST_SWEEP_COMPLETED_AT_SETTING_KEY = "last_sweep_completed_at";

interface SweepClaims {
  date: string;
  slots: string[];
}

/** 今天已认领的时间点。升级迁移：只有 legacy last_sweep_date=今天时，视「已到点
 *  的 slot 全部已认领」，避免升级当日按新语义重扫一遍。 */
async function readSweepClaims(
  repository: Pick<WorkflowRepository, "getSetting" | "setSetting">,
  today: string,
  hhmm: string,
  times: readonly string[],
): Promise<string[]> {
  const raw = (await repository.getSetting(LAST_SWEEP_CLAIMS_SETTING_KEY))?.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<SweepClaims>;
      if (parsed.date === today && Array.isArray(parsed.slots)) {
        // 读时归一（过滤非法/去重/排序）：手改坏值不进内存、也不会在回滚时被写回。
        return [...new Set(parsed.slots.filter((slot): slot is string => typeof slot === "string" && HHMM_RE.test(slot)))].sort();
      }
    } catch {
      // 烂 JSON 当无认领
    }
    return [];
  }
  const legacyDate = (await repository.getSetting(LAST_SWEEP_DATE_SETTING_KEY))?.trim();
  if (legacyDate === today) {
    // Freeze the migration once. Recalculating this set at every tick
    // would silently absorb later slots as they became due.
    const slots = times.filter(slot => hhmm >= slot);
    await repository.setSetting(LAST_SWEEP_CLAIMS_SETTING_KEY, JSON.stringify({ date: today, slots }));
    return slots;
  }
  return [];
}

/** Seed a newly shared schedule once, including upgrades from the single daily slot. */
export async function initialCinemaSweepClaims(repository: WorkflowRepository, times: readonly string[]) {
  const { date, hhmm } = beijingDateTime();
  const slots = await readSweepClaims(repository, date, hhmm, times);
  return slots.length ? { date, slots } : null;
}

/** Beijing wall-clock "date" (YYYY-MM-DD) and "HH:MM" right now. */
export function beijingDateTime(): { date: string; hhmm: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hhmm: `${get("hour")}:${get("minute")}` };
}

export const AUTO_UPDATE_ENABLED_SETTING_KEY = "auto_update_enabled";
export const AUTO_UPDATE_TIME_SETTING_KEY = "auto_update_time";
const AUTO_UPDATE_LAST_ATTEMPT_SETTING_KEY = "auto_update_last_attempt";
export const AUTO_UPDATE_FAIL_STREAK_SETTING_KEY = "auto_update_fail_streak";

/** The auto-update switch and its hour (Beijing time). Off unless explicitly turned on;
 *  a missing or malformed hour (anything but a whole hour) reads as the 04:00 default. */
export async function getAutoUpdateSettings(
  repository: { getSetting(key: string): Promise<string | null> },
): Promise<{ enabled: boolean; time: string }> {
  return { enabled: await isAutoUpdateEnabled(repository), time: await getAutoUpdateTime(repository) };
}

async function isAutoUpdateEnabled(repository: { getSetting(key: string): Promise<string | null> }): Promise<boolean> {
  return (await repository.getSetting(AUTO_UPDATE_ENABLED_SETTING_KEY))?.trim() === "1";
}

async function getAutoUpdateTime(repository: { getSetting(key: string): Promise<string | null> }): Promise<string> {
  const time = (await repository.getSetting(AUTO_UPDATE_TIME_SETTING_KEY))?.trim();
  return time && isAutoUpdateTime(time) ? time : DEFAULT_AUTO_UPDATE_TIME;
}

/** Failed attempts at one release. `at` is when the last counted attempt ended: one failed
 *  attempt is counted once, however many days its status stays on the updater. */
interface AutoUpdateFailStreak {
  tag: string;
  count: number;
  at: string;
}

export function parseAutoUpdateFailStreak(raw: string | null): AutoUpdateFailStreak | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AutoUpdateFailStreak> | null;
    if (
      parsed &&
      typeof parsed.tag === "string" &&
      typeof parsed.count === "number" &&
      Number.isInteger(parsed.count) &&
      parsed.count > 0
    ) {
      return { tag: parsed.tag, count: parsed.count, at: typeof parsed.at === "string" ? parsed.at : "" };
    }
  } catch {
    // A hand-edited or damaged value counts as no failures.
  }
  return null;
}

const AUTO_UPDATE_FEED_RETRY_MS = 30 * 60 * 1000;
const AUTO_UPDATE_MAX_FEED_RETRIES = 3;
let autoUpdateFeedRetry: { date: string; retries: number; nextAt: number } | null = null;
let autoUpdateCheckInFlight = false;

/** One daily decision after the configured Beijing hour. Only a missing feed gets
 *  another look. Keep that cooldown in memory and persist the day before dispatch. */
export async function runAutoUpdateIfDue(): Promise<void> {
  if (autoUpdateCheckInFlight || isDemoMode() || resolveIsDesktop()) return;
  autoUpdateCheckInFlight = true;
  try {
    await checkDailyAutoUpdate();
  } finally {
    autoUpdateCheckInFlight = false;
  }
}

async function checkDailyAutoUpdate(): Promise<void> {
  const repository = getWorkflowRepository();
  // Off by default and asked every tick: read the switch alone first.
  if (!(await isAutoUpdateEnabled(repository))) return;
  const time = await getAutoUpdateTime(repository);
  const { date, hhmm } = beijingDateTime();
  const retry = autoUpdateFeedRetry?.date === date ? autoUpdateFeedRetry : null;
  if (hhmm < time || (retry && Date.now() < retry.nextAt)) return;
  const lastAttemptDate = (await repository.getSetting(AUTO_UPDATE_LAST_ATTEMPT_SETTING_KEY))?.trim() ?? null;
  if (lastAttemptDate === date) return;

  // Dynamic: update-view-server imports this module.
  const { loadUpdateView } = await import("./update-view-server");
  let view;
  try {
    view = await loadUpdateView();
  } catch (error) {
    recordDiagnosticError("updater", classifyDiagnosticErrorCode(error));
    console.warn("[auto-update] release check failed", error instanceof Error ? error.message : String(error));
  }
  const updater = view?.updater;
  // The changelog may still contain R2 desktop installers when GitHub is unavailable.
  const retryableFeedFailure = !view || ((view.status === "offline" || !view.releases.some(r => !r.desktopOnly)) && updater &&
    (updater.phase === "idle" || updater.phase === "done") &&
    !updater.pendingRestore && !updater.needsManualRecovery && !updater.servingUnknown);
  const retries = retry?.retries ?? 0;
  if (retryableFeedFailure && retries < AUTO_UPDATE_MAX_FEED_RETRIES && !isUpdateHoldActive(Date.now())) {
    autoUpdateFeedRetry = { date, retries: retries + 1, nextAt: Date.now() + AUTO_UPDATE_FEED_RETRY_MS };
    return;
  }

  autoUpdateFeedRetry = null;
  await repository.setSetting(AUTO_UPDATE_LAST_ATTEMPT_SETTING_KEY, date);
  if (!updater || !view?.available) return;
  const { tag, commit } = view.available;
  let failStreak = parseAutoUpdateFailStreak(await repository.getSetting(AUTO_UPDATE_FAIL_STREAK_SETTING_KEY));
  // The last attempt at this same release failed: count it (once) before deciding.
  if (updater.targetTag === tag && (updater.phase === "rolled_back" || updater.phase === "failed")) {
    const at = updater.finishedAt ?? updater.startedAt ?? "";
    if (!failStreak || failStreak.tag !== tag) {
      failStreak = { tag, count: 1, at };
      recordDiagnosticError("updater", "internal_error");
    } else if (failStreak.at !== at) {
      failStreak = { tag, count: failStreak.count + 1, at };
      recordDiagnosticError("updater", "internal_error");
    }
    await repository.setSetting(AUTO_UPDATE_FAIL_STREAK_SETTING_KEY, JSON.stringify(failStreak));
  }
  const due = shouldAutoUpdate({
    enabled: true,
    time,
    now: { date, hhmm },
    lastAttemptDate,
    available: tag,
    failStreak,
    updater,
    updateHoldActive: isUpdateHoldActive(Date.now()),
  });
  if (!due) return;
  const { isReleaseCommit, requestUpdate } = await import("./updater-client");
  const result = isReleaseCommit(commit) ? await requestUpdate(tag, { expectedCommit: commit }) : await requestUpdate(tag);
  if (result.ok) console.log(`[auto-update] started ${tag}`);
  else console.warn(`[auto-update] ${tag} not started: ${result.reason}`);
}

// Route bundles and the background worker share flights only within a mount.
const enrichmentRuntime = globalThis as typeof globalThis & {
  __mediaryEnrichment?: WeakMap<object, TmdbEnrichmentCoordinator>;
};
function enrichmentCoordinator(repo: WorkflowRepository) {
  const signal = managedFor(repo)?.signal;
  const owner = signal ?? repo;
  const coordinators = enrichmentRuntime.__mediaryEnrichment ??= new WeakMap();
  let coordinator = coordinators.get(owner);
  if (!coordinator) {
    coordinator = new TmdbEnrichmentCoordinator(signal);
    coordinators.set(owner, coordinator);
  }
  return coordinator;
}
const TMDB_WARM_IDLE_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes when library is caught up
const TMDB_WARM_BACKFILL_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes while progressive backfill has more items
const TMDB_WARM_BATCH_SIZE = 6;
let nextTmdbWarmAtMs = 0;
let tmdbWarmInFlight = false;
let genreAccountCursor = 0;
const genreBacklogAccounts = new Set<string>();

/** One account per turn, even on a multi-account NAS. Never write to a mounted viewer or restore replica. */
export async function warmHostGenreIndex(repository: WorkflowRepository, accountId: string, budgetMs: number) {
  if (isDemoMode() || budgetMs <= 0 || isUpdateHoldActive(Date.now()) ||
      !await canManageCinema(accountId, repository)) return;
  const managed = managedFor(repository);
  if (managed?.attached && (!managed.activeDirectory || !await managed.maySchedule())) return;
  return backfillTrackedTitleGenres({
    repository, accountId, coordinator: enrichmentCoordinator(repository), budgetMs,
    ...(managed ? { signal: managed.signal } : {}),
    getProvider: async () => {
      const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId, repository));
      return accesses.length ? createTmdbMetadataProvider(accesses) : null;
    },
  });
}

/** Lazily warm TMDB cinema metadata (ratings, genres, cast, studios, runtimes, season posters,
 *  episode titles/overviews/stills) for a small set of focused Virtual Emby targets within a
 *  tight latency budget. No-op in demo mode. */
export async function ensureVirtualEmbyTmdbEnrichment(
  targets: readonly TmdbEnrichmentTarget[],
): Promise<boolean | void> {
  if (isDemoMode() || targets.length === 0) return false;
  const repository = getWorkflowRepository();
  const coordinator = enrichmentCoordinator(repository);
  // Capture the database now. A late completion must never resolve a profile
  // proxy against a different cinema after a mount switch.
  const owner = await managedFor(repository)?.currentRepository() ?? repository;
  return coordinator.ensureTargetsWithinBudget({
    repository: owner,
    getProvider: async () => {
      const accesses = await getTmdbAccesses(repository);
      return accesses.length > 0 ? createTmdbMetadataProvider(accesses) : null;
    },
    targets,
  });
}

/** On-demand person biography & known-works lookup via the protected TMDB access chain.
 *  Bounded timeout; callers must verify credits membership before invoking. */
export async function fetchTmdbPersonDetails(
  accountId: string,
  personId: number,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<import("@media-track/workflow").TmdbPersonDetail | null> {
  if (
    isDemoMode() ||
    !accountId ||
    accountId === UNAUTHENTICATED_ACCOUNT_ID ||
    !Number.isSafeInteger(personId) ||
    personId <= 0
  ) {
    return null;
  }
  const repository = getWorkflowRepository();
  const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId, repository));
  const provider = createTmdbMetadataProvider(accesses);
  const timeout = AbortSignal.timeout(options?.timeoutMs ?? 2_500);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  return provider.getPersonDetails(personId, { signal });
}

/** Background progressive warmer for TMDB cinema metadata cache (`genres`, `runtimeMinutes`,
 *  ratings, cast, season posters, episode titles/stills). Powers Spaces mood/runtime curation,
 *  MediaDetailSheet, AND Virtual Emby — so it warms politely regardless of whether Virtual Emby
 *  is enabled. Self-throttled (2 min while unattempted backlog remains, 30 min once caught up);
 *  guarded against overlap and skipped during update hold or demo mode. */
export async function runTmdbEnrichmentWarmIfDue(): Promise<void> {
  if (isDemoMode() || tmdbWarmInFlight) return;
  const nowMs = Date.now();
  if (nowMs < nextTmdbWarmAtMs || isUpdateHoldActive(nowMs)) return;
  tmdbWarmInFlight = true;
  try {
    const repository = getWorkflowRepository();
    const managed = managedFor(repository);
    await managed?.start();
    // Local TMDB enrichment is device-local (not replicated via sync), so allow
    // mounted viewers with valid read access to warm their own cache; keep
    // host-only genre indexing gated by `maySchedule()` inside `warmHostGenreIndex`.
    if (managed?.attached) {
      const decision = await managed.decision();
      if (!managed.activeDirectory || decision.access.view === "locked") return;
    }
    const coordinator = enrichmentCoordinator(repository);
    const owner = await managed?.currentRepository() ?? repository;
    // Reserve next window before running so concurrent checks never pile up.
    nextTmdbWarmAtMs = nowMs + TMDB_WARM_IDLE_INTERVAL_MS;
    const res = await warmLibraryTmdbEnrichment({
      repository: owner,
      coordinator,
      maxFetches: TMDB_WARM_BATCH_SIZE,
      nowMs,
      getProvider: async () => {
        const accesses = await getTmdbAccesses(repository);
        return accesses.length > 0 ? createTmdbMetadataProvider(accesses) : null;
      },
    });
    const accounts = [...new Set([DEFAULT_ACCOUNT_ID, ...(await repository.listAccounts()).map(a => a.id)])];
    const accountSet = new Set(accounts);
    for (const id of genreBacklogAccounts) {
      if (!accountSet.has(id)) genreBacklogAccounts.delete(id);
    }
    const accountId = accounts[genreAccountCursor++ % accounts.length]!;
    const remainingBudgetMs = DEFAULT_WARM_PASS_BUDGET_MS - (Date.now() - nowMs);
    const genres = await warmHostGenreIndex(repository, accountId, remainingBudgetMs);
    if (genres?.hasMore) {
      genreBacklogAccounts.add(accountId);
    } else if (remainingBudgetMs > 0 && !isUpdateHoldActive(Date.now())) {
      genreBacklogAccounts.delete(accountId);
    }
    if (res.hasMore || genreBacklogAccounts.size > 0) {
      // Unattempted eligible backlog remains — schedule next polite batch in 2 minutes.
      nextTmdbWarmAtMs = Date.now() + TMDB_WARM_BACKFILL_INTERVAL_MS;
    }
    if (res.fetched > 0) {
      console.log(
        `[tmdb-enrichment] warmed TMDB cinema metadata for ${res.fetched} item(s) (checked=${res.checkedTargets}, failed=${res.failed}, hasMore=${res.hasMore})`,
      );
    }
  } finally {
    tmdbWarmInFlight = false;
  }
}

type PatrolStartRefusal = "update_in_progress" | "already_running" | "not_primary";
type ScheduledType3Result = {
  outcomes: Awaited<ReturnType<typeof runScheduledType3Monitoring>>;
  skipped?: "already_swept_today" | "before_scheduled_time" | PatrolStartRefusal;
  scheduledFor?: string;
};
type PatrolRefused = { started: false; reason: PatrolStartRefusal };
type PatrolStart = PatrolRefused | { started: true; completion: Promise<ScheduledType3Result> };
type ManualPatrolStart = PatrolRefused | { started: true };
type PatrolSchedule = { date: string; priorClaims: string[]; due: string[]; cinema?: CinemaSchedule };

// Like the updater hold, this must be shared by the separately bundled Next.js
// instrumentation worker and route handlers in the same Node process.
const PATROL_STATE_KEY = Symbol.for("mediary-scout.patrol-state");
const patrolProcess = globalThis as typeof globalThis & {
  [PATROL_STATE_KEY]?: {
    checkingSchedule: boolean;
    patrolSweepInFlight: boolean;
    manualAdmission: Promise<ManualPatrolStart> | null;
  };
};
const patrolState = patrolProcess[PATROL_STATE_KEY] ??= {
  checkingSchedule: false, patrolSweepInFlight: false, manualAdmission: null,
};

export async function getPatrolStatus(repo: Pick<WorkflowRepository, "getSetting"> = getWorkflowRepository()): Promise<{ running: boolean; lastCompletedAt: string | null }> {
  // Sample running before the DB read: a sweep that finishes during the read
  // should cause one additional poll, not an early stop with a stale timestamp.
  const running = patrolState.patrolSweepInFlight;
  const lastCompletedAt = await repo.getSetting(LAST_SWEEP_COMPLETED_AT_SETTING_KEY);
  return { running, lastCompletedAt };
}

function patrolStartRefusal(): PatrolStartRefusal | null {
  if (isUpdateHoldActive(Date.now())) return "update_in_progress";
  return patrolState.patrolSweepInFlight ? "already_running" : null;
}

async function checkPatrolAdmission() {
  const blocked = patrolStartRefusal();
  if (blocked) return { allowed: false as const, reason: blocked };
  // The lease gate can persist a renewed grant. Don't let the updater swap the
  // process between the cloud renewal and its local write.
  return whileInFlight(() => canCurrentDeviceRunScheduledPatrol());
}

function startPatrolSweep(leaseDeadlineMs: number | undefined, schedule?: PatrolSchedule): PatrolStart {
  // Recheck after all awaits, then take the slot synchronously. A hold or another
  // sweep may have started while this request was checking eligibility.
  const blocked = patrolStartRefusal();
  if (blocked) return { started: false, reason: blocked };
  if (leaseDeadlineMs !== undefined && Date.now() >= leaseDeadlineMs) return { started: false, reason: "not_primary" };
  patrolState.patrolSweepInFlight = true;
  const completion = whileInFlight(() => runScheduledType3Now(leaseDeadlineMs, schedule)).finally(() => {
    patrolState.patrolSweepInFlight = false;
  });
  return { started: true, completion };
}

function patrolResult(start: PatrolStart): ScheduledType3Result | Promise<ScheduledType3Result> {
  return start.started ? start.completion : { skipped: start.reason, outcomes: [] };
}

async function checkPatrolSchedule(shared: boolean): Promise<PatrolSchedule | ScheduledType3Result> {
  const repository = getWorkflowRepository();
  const cinema = shared ? await getCinemaSchedule() : null;
  if (shared && !cinema) return { skipped: "not_primary", outcomes: [] };
  const times = cinema?.times ?? await getDailySweepTimes(repository);
  const { date, hhmm } = beijingDateTime();
  const priorClaims = cinema ? (cinema.completed?.date === date ? [...cinema.completed.slots] : [])
    : await readSweepClaims(repository, date, hhmm, times);
  return resolvePatrolSlots(times, date, hhmm, priorClaims, cinema);
}

function resolvePatrolSlots(times: readonly string[], date: string, hhmm: string, priorClaims: string[],
  cinema?: CinemaSchedule | null): PatrolSchedule | ScheduledType3Result {
  const due = times.filter((slot) => hhmm >= slot && !priorClaims.includes(slot));
  if (due.length > 0) return { date, priorClaims, due, ...(cinema ? { cinema } : {}) };
  const next = times.find((slot) => slot > hhmm);
  return next
    ? { skipped: "before_scheduled_time", scheduledFor: next, outcomes: [] }
    : { skipped: "already_swept_today", outcomes: [] };
}

/** Run all due, unclaimed slots as one sweep. `force` runs without consuming any
 *  scheduled slot. Cron and the worker can await the result; Settings only needs
 *  a receipt, so use startManualPatrolInBackground for its request path. */
export async function runScheduledType3(options?: { force?: boolean }): Promise<ScheduledType3Result> {
  // The queue worker polls every three seconds. A published schedule can
  // rule out work locally, but never authorize a sweep or a schedule change.
  if (!options?.force && !patrolStartRefusal() && !patrolState.checkingSchedule) {
    const repo = getWorkflowRepository();
    const published = managedFor(repo)?.publishedPatrolSchedule;
    if (published) {
      const times = await getDailySweepTimes(repo);
      if (JSON.stringify(times) === JSON.stringify(published.times)) {
        const { date, hhmm } = beijingDateTime();
        const claims = published.completed?.date === date ? [...published.completed.slots] : [];
        const preview = resolvePatrolSlots(times, date, hhmm, claims);
        if ("outcomes" in preview) return preview;
      }
    }
  }
  const gate = await checkPatrolAdmission();
  if (!gate.allowed) return { skipped: gate.reason, outcomes: [] };
  if (options?.force) return patrolResult(startPatrolSweep(gate.leaseDeadlineMs));

  // Recheck here because the lease gate yielded. A second scheduler must not
  // read the claims while the first is still writing them. An idle schedule
  // read alone does not take the sweep slot away from a manual caller.
  const blocked = patrolStartRefusal();
  if (blocked || patrolState.checkingSchedule) return { skipped: blocked ?? "already_running", outcomes: [] };
  patrolState.checkingSchedule = true;
  try {
    const schedule = await whileInFlight(() => checkPatrolSchedule(gate.leaseDeadlineMs !== undefined));
    if ("outcomes" in schedule) return schedule;
    return patrolResult(startPatrolSweep(gate.leaseDeadlineMs, schedule));
  } finally {
    patrolState.checkingSchedule = false;
  }
}

async function admitManualPatrol(): Promise<ManualPatrolStart> {
  const gate = await checkPatrolAdmission();
  if (!gate.allowed) return { started: false, reason: gate.reason };
  const start = startPatrolSweep(gate.leaseDeadlineMs);
  if (!start.started) return start;
  // Self-hosted Node process; whileInFlight still covers the entire detached sweep.
  void start.completion.catch((error: unknown) => {
    console.error("[patrol-now] background sweep failed:", error);
  });
  return { started: true };
}

export async function startManualPatrolInBackground(): Promise<ManualPatrolStart> {
  const blocked = patrolStartRefusal();
  if (blocked) return { started: false, reason: blocked };
  if (patrolState.manualAdmission) {
    // A concurrent click shares the lease check. It never queues a second
    // sweep, even if the first one finishes before a second check would finish.
    const first = await patrolState.manualAdmission;
    return first.started ? { started: false, reason: "already_running" } : first;
  }
  patrolState.manualAdmission = admitManualPatrol();
  try {
    return await patrolState.manualAdmission;
  } finally {
    patrolState.manualAdmission = null;
  }
}

async function runScheduledType3Now(leaseDeadlineMs: number | undefined, schedule?: PatrolSchedule): Promise<ScheduledType3Result> {
  let syncEnabled = leaseDeadlineMs !== undefined;
  let currentLeaseDeadlineMs = leaseDeadlineMs ?? 0;
  const repository = getWorkflowRepository();
  const { date: claimDate, priorClaims, due: claimedNow } = schedule ?? { date: "", priorClaims: [], due: [] };
  // Electron has a single-instance lock and one in-flight sweep. Keep the
  // durable checkpoint at the last completed slot until this run finishes,
  // so closing the app mid-sweep leaves the missed slots due on restart.
  const deferClaims = resolveIsDesktop() || !!schedule?.cinema;
  const saveClaims = () => repository.setSetting(LAST_SWEEP_CLAIMS_SETTING_KEY,
    JSON.stringify({ date: claimDate, slots: [...new Set([...priorClaims, ...claimedNow])].sort() }));
  if (schedule && !deferClaims) await saveClaims();
  const startedAt = new Date().toISOString();
  // Opportunistic history GC: drop finished runs (and children) older than 30d so
  // the claim/activity paths stay lean. Best-effort — never blocks the sweep.
  try {
    const cutoff = new Date(Date.parse(startedAt) - FINISHED_RUN_RETENTION_MS).toISOString();
    const pruned = await repository.pruneFinishedWorkflowRuns(cutoff);
    if (pruned > 0) {
      console.log(`[patrol] pruned ${pruned} finished workflow run(s) older than 30d`);
    }
  } catch (error) {
    console.error(
      `[patrol] pruneFinishedWorkflowRuns failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let result: Awaited<ReturnType<typeof runScheduledType3Monitoring>>;
  // Set when an update hold stopped a show from being reserved mid-sweep: the sweep is
  // then not complete, and its slots must stay open for the new version.
  let heldBack = false;
  let lostLease = false;
  let renewing: Promise<void> | undefined;
  // Force bypasses schedule slots, not ownership. The synchronous deadline
  // gates new work even while a heartbeat is blocked or the cloud is offline.
  const leaseExpired = () => syncEnabled && Date.now() >= currentLeaseDeadlineMs;
  const heartbeat = setInterval(() => {
    if (renewing || lostLease) return;
    renewing = whileInFlight(() => canCurrentDeviceRunScheduledPatrol()).then(result => {
      if (!result.allowed || leaseExpired() || (syncEnabled && result.leaseDeadlineMs === undefined)) lostLease = true;
      else if (result.leaseDeadlineMs !== undefined) {
        syncEnabled = true;
        currentLeaseDeadlineMs = result.leaseDeadlineMs;
      }
    }, () => { lostLease = true; }).finally(() => { renewing = undefined; });
  }, PATROL_LEASE_TTL_MS / 4);
  const mayContinuePatrol = () => !lostLease && !leaseExpired() && mayStartRun();
  const mayStartPatrolWork = () => {
    if (mayContinuePatrol()) return true;
    heldBack = true;
    return false;
  };
  try {
    await hydratePan115CookieFromDb();
    const sync = tmdbSeasonMetadataSync();
    type TrackedStateItem = Awaited<ReturnType<WorkflowRepository["listAllTrackedSeasonStates"]>>[number];
    let observedStates: TrackedStateItem[] = [];
    let stateCursor = 0;
    const observedSkipWorkKeys = new Set<string>();
    const observedFrozenDrives = new Set<string>();
    const patrolDefaultDrives = new Map<string, Promise<string | null>>();
    const patrolDiscovery = new Map<string, ReturnType<ReplacementAcquisitionGuard>>();
    const replacementGuard = buildReplacementDiscoveryGuard(repository, "patrol");
    const checkPatrolAcquisition: ReplacementAcquisitionGuard = (work) => {
      const key = JSON.stringify([work.accountId, work.drive]);
      let eligibility = patrolDiscovery.get(key);
      if (!eligibility) {
        eligibility = replacementGuard(work).catch((error: unknown) => {
          console.error(`[patrol] discovery check failed for ${work.accountId}/${work.drive}: ${String(error)}`);
          return { allowed: false as const, message: "暂时无法检查搜索源配置。" };
        });
        patrolDiscovery.set(key, eligibility);
      }
      return eligibility;
    };
    const patrolStatesBySeasonKey = new Map<string, TrackedStateItem>();
    let patrolQueuesByScope: Map<string, Array<{ mediaType: MediaType; tmdbId: number }>> | null = null;
    const patrolRankOf = (s: TrackedStateItem): number =>
      (s.title.type === "movie" || (s.season.status === "active" && s.episodes.length > 0) ? 1_000_000 : 0) +
      s.episodes.filter((ep) => ep.obtained).length;
    const patrolWorkKey = (acct: string, drive: string | null | undefined, titleKey: string) =>
      JSON.stringify([acct, drive ?? "", titleKey]);
    const canWritePatrol = async ({ accountId = DEFAULT_ACCOUNT_ID, connectedStorageId = null, title }:
      { accountId?: string; connectedStorageId?: string | null; title: MediaTitle }) =>
      mayStartPatrolWork() && !await isMediarySyncAcquisitionHeldByPeer(accountId, connectedStorageId,
        { mediaType: title.type, tmdbId: title.tmdbId, candidateId: "", title: title.title }) && mayStartPatrolWork();
    const patrolRepository: WorkflowRepository = new Proxy(withMobileProgressSync(repository), {
      get(target, prop) {
        if (prop === "confirmCompletedSeasonEnd") {
          return async (state: TrackedStateItem) => {
            if (await canWritePatrol(state)) await target.confirmCompletedSeasonEnd(state);
          };
        }
        if (prop === "reserveWorkflowRun") {
          // Replacement requests and janitor recovery also reserve runs, and
          // may have awaited more reads since their last scheduling check.
          return async (arg: Parameters<WorkflowRepository["reserveWorkflowRun"]>[0]) => {
            if (!await canWritePatrol(arg)) return { status: "not_tracked" as const };
            return target.reserveWorkflowRun(arg);
          };
        }
        if (prop === "listAllTrackedSeasonStates") {
          return async () => {
            const rows = await target.listAllTrackedSeasonStates();
            observedStates = rows;
            stateCursor = 0;
            return rows;
          };
        }
        if (prop === "listWorksWithPendingMessages") {
          return async (arg: Parameters<WorkflowRepository["listWorksWithPendingMessages"]>[0]) => {
            const works = await target.listWorksWithPendingMessages(arg);
            for (const w of works) observedSkipWorkKeys.add(patrolWorkKey(w.accountId, w.drive, w.titleKey));
            return works;
          };
        }
        if (prop === "listWorksWithPendingReplacements") {
          return async () => {
            const works = await target.listWorksWithPendingReplacements();
            for (const w of works) observedSkipWorkKeys.add(patrolWorkKey(w.accountId, w.drive, w.titleKey));
            return works;
          };
        }
        if (prop === "listWorksWithProcessingMessages") {
          return async () => {
            const works = await target.listWorksWithProcessingMessages();
            for (const w of works) observedSkipWorkKeys.add(patrolWorkKey(w.accountId, w.drive, w.titleKey));
            return works;
          };
        }
        if (prop === "listActiveWorkflowRuns") {
          return async (arg?: Parameters<WorkflowRepository["listActiveWorkflowRuns"]>[0]) => {
            const runs = await target.listActiveWorkflowRuns(arg);
            if (typeof arg === "object" && arg !== null && arg.connectedStorageId === null) {
              for (const run of runs) {
                if (run.workflowRun.kind === "replace_request" || run.workflowRun.kind === "staging_recovery") {
                  observedSkipWorkKeys.add(patrolWorkKey(run.accountId, run.connectedStorageId, run.title.id));
                }
              }
            }
            return runs;
          };
        }
        if (prop === "listConnectedStorages") {
          return async (acct: string) => {
            const rows = await target.listConnectedStorages(acct);
            for (const r of rows) {
              if (r.status === "frozen") observedFrozenDrives.add(r.id);
            }
            return rows;
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const pausedByAccount = new Map<string, Promise<Set<number>>>();
    const isPatrolPaused = async (target: {
      accountId: string;
      tmdbId: number;
      mediaType: "movie" | "tv" | "anime";
      recheck?: boolean;
    }): Promise<boolean> => {
      // Recovery follows a potentially slow metadata request. Re-read without
      // consuming another drive's context or trusting the sweep's cached list.
      if (target.recheck) {
        return getPausedAutoChaseIds(getAccountScopedSettings(target.accountId))
          .then(ids => ids.includes(target.tmdbId)).catch(() => true);
      }
      let matchedState: TrackedStateItem | undefined;
      while (stateCursor < observedStates.length) {
        const cand = observedStates[stateCursor]!;
        stateCursor += 1;
        if (observedSkipWorkKeys.has(patrolWorkKey(cand.accountId, cand.connectedStorageId, cand.title.id))) {
          continue;
        }
        let defDrive = patrolDefaultDrives.get(cand.accountId);
        if (!defDrive) {
          defDrive = defaultDriveIdOf(cand.accountId);
          patrolDefaultDrives.set(cand.accountId, defDrive);
        }
        const effDrive = cand.connectedStorageId ?? (await defDrive);
        if (effDrive !== null && observedFrozenDrives.has(effDrive)) {
          continue;
        }
        if (!isFakeWorkflowAdapter() && !(await checkPatrolAcquisition({
          accountId: cand.accountId, drive: cand.connectedStorageId ?? "", titleKey: cand.title.id,
        })).allowed) continue;
        if (
          cand.accountId === target.accountId &&
          cand.title.tmdbId === target.tmdbId &&
          cand.title.type === target.mediaType
        ) {
          matchedState = cand;
          break;
        }
      }
      let paused = false;
      if (target.mediaType !== "movie") {
        let load = pausedByAccount.get(target.accountId);
        if (!load) {
          load = getPausedAutoChaseIds(getAccountScopedSettings(target.accountId))
            .then((ids) => new Set(ids))
            .catch(() => new Set<number>());
          pausedByAccount.set(target.accountId, load);
        }
        const set = await load;
        paused = set.has(target.tmdbId);
      }
      if (!paused && matchedState) {
        const seasonKey = `${matchedState.accountId}::${matchedState.season.id}`;
        const picked = patrolStatesBySeasonKey.get(seasonKey);
        if (!picked || patrolRankOf(matchedState) > patrolRankOf(picked)) {
          patrolStatesBySeasonKey.set(seasonKey, matchedState);
        }
      }
      return paused;
    };
    const dequeuePatrolTarget = (acct: string, storageId?: string | null) => {
      if (!patrolQueuesByScope) {
        patrolQueuesByScope = new Map();
        for (const s of patrolStatesBySeasonKey.values()) {
          const scopeKey = `${s.accountId}::${s.connectedStorageId ?? ""}`;
          const list = patrolQueuesByScope.get(scopeKey) ?? [];
          list.push({ mediaType: s.title.type, tmdbId: s.title.tmdbId });
          patrolQueuesByScope.set(scopeKey, list);
        }
      }
      return patrolQueuesByScope.get(`${acct}::${storageId ?? ""}`)?.shift();
    };
    const resolvePatrolContext = buildAccountContextResolver(dequeuePatrolTarget);
    result = await runScheduledType3Monitoring({
      repository: patrolRepository,
      // Real dependencies are resolved per account only after the patrol gate;
      // inactive accounts may have neither a drive nor functioning model config.
      resourceProvider: unconfiguredResourceProvider,
      storage: createUnconfiguredStorageExecutor(),
      model: createStubAcquisitionModel(),
      storageParentDirectoryId: "",
      staleActiveRunTimeoutMs: 30 * 60 * 1000,
      maxConcurrentRuns: await getPatrolConcurrency(repository),
      resolveDriveId: defaultDriveIdOf,
      resolveAccountContext: async (accountId, driveId) => mayStartPatrolWork() ? resolvePatrolContext(accountId, driveId) : {},
      onAuthErrorFreeze: async (id, reason) => { await freezeConnectedStorage(id, reason); },
      isPatrolPaused,
      ...(!isFakeWorkflowAdapter() ? { checkAcquisition: checkPatrolAcquisition } : {}),
      mayStartRun: mayStartPatrolWork,
      ...runnerSubtitleRoot(repository),
      ...(sync ? { syncSeasonMetadata: sync } : {}),
    });
    // Release this call's slots (as on a failure) and do not stamp a completed sweep,
    // so the new version patrols the rest today. Seasons that did run are only re-checked.
    const stopForUpdate = async () => {
      if (claimedNow.length > 0 && !deferClaims) {
        await repository.setSetting(
          LAST_SWEEP_CLAIMS_SETTING_KEY,
          JSON.stringify({ date: claimDate, slots: priorClaims }),
        );
      }
      await pushNotificationsSince(repository, startedAt, { sweep: true });
      return { skipped: lostLease || leaseExpired() ? "not_primary" as const : "update_in_progress" as const, outcomes: result };
    };
    if (heldBack || lostLease || leaseExpired()) return await stopForUpdate();
    try {
      const janitor = await sweepOrphanStagingDirs({
        repository: patrolRepository,
        drives: await stagingJanitorDrives(mayStartPatrolWork),
        now: new Date().toISOString(),
        mayStartRun: mayStartPatrolWork,
      });
      if (janitor.held) heldBack = true;
    } catch (error) {
      console.error(
        `[patrol] staging janitor failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // The janitor stopped for an update, or the hold started after both had passed their
    // checks: either way the new version should run today's sweep, so do not mark it done.
    clearInterval(heartbeat);
    await renewing;
    if (heldBack || !mayContinuePatrol()) return await stopForUpdate();
    if (schedule?.cinema && !await completeCinemaSchedule(schedule.cinema, claimDate, claimedNow)) {
      lostLease = true;
      return await stopForUpdate();
    }
    if (schedule && deferClaims) await saveClaims();
    await repository.setSetting(LAST_SWEEP_COMPLETED_AT_SETTING_KEY, new Date().toISOString());
    await pushNotificationsSince(repository, startedAt, { sweep: true });
    // One bounded, host-only rotation a day. It does not hold a patrol lease,
    // queue an acquisition, or cause a successful sweep to run a second time.
    if (schedule && !isFakeWorkflowAdapter() && !isDemoMode() && await canManageCinema(DEFAULT_ACCOUNT_ID, repository).catch(() => false)) {
      void import("./virtual-emby-backfill-runner")
        .then(({ startVirtualEmbyBackfill }) => startVirtualEmbyBackfill(DEFAULT_ACCOUNT_ID, { dailyDate: claimDate }))
        .catch(() => console.warn("[library] daily calibration unavailable"));
    }
    return { outcomes: result };
  } catch (error) {
    // The sweep failed before completing — release THIS call's claims (keep the
    // prior ones) so the next ping retries today's due slots instead of skipping
    // until tomorrow. Per-season failures are swallowed inside the monitor, so
    // this only fires on infra-level errors.
    if (claimedNow.length > 0 && !deferClaims) {
      try {
        await repository.setSetting(
          LAST_SWEEP_CLAIMS_SETTING_KEY,
          JSON.stringify({ date: claimDate, slots: priorClaims }),
        );
      } catch {
        // best-effort release; nothing else to do
      }
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
    void runMediarySyncNow(DEFAULT_ACCOUNT_ID);
  }
}

/**
 * The Type 3 sweep's TMDB re-sync (the GUI's `sync_all`): refresh each tracked
 * season's aired/total from TMDB so the sweep discovers episodes that aired
 * after tracking began. Returns undefined when TMDB isn't configured, leaving
 * the sweep on stored counts.
 */
function syncOption(): { syncSeasonMetadata?: SeasonMetadataSync } {
  const sync = tmdbSeasonMetadataSync();
  return sync ? { syncSeasonMetadata: sync } : {};
}

export function tmdbSeasonMetadataSync(): SeasonMetadataSync | undefined {
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER !== "tmdb") {
    return undefined;
  }
  return async ({ tmdbId, seasonNumber, accountId }) => {
    const settings = getAccountScopedSettings(accountId && accountId !== UNAUTHENTICATED_ACCOUNT_ID ? accountId : DEFAULT_ACCOUNT_ID);
    const target = await prepareTrackingTarget({
      tmdbId,
      mediaType: "tv",
      seasonNumber,
      includeAirDates: true,
      qualityPreference: defaultQuality(),
      metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(settings)),
    });
    return {
      ...(target.airDates && { airDates: target.airDates }),
      ...(target.episodeTitles && { episodeTitles: target.episodeTitles }),
      ...(target.season.broadcastStatus && { broadcastStatus: target.season.broadcastStatus }),
      latestAiredEpisode: target.season.latestAiredEpisode,
      ...(target.season.summaryAiredEpisode !== undefined && { summaryAiredEpisode: target.season.summaryAiredEpisode }),
      totalEpisodes: target.season.totalEpisodes,
    };
  };
}

/** One fresh executor per connected drive. Frozen drives are handed over with an
 *  empty executor — the janitor skips them before any call. A drive whose
 *  executor cannot be built is omitted; the rest of the patrol still runs. */
async function stagingJanitorDrives(mayStart: () => boolean): Promise<StagingJanitorDrive[]> {
  const repository = getWorkflowRepository();
  const drives: StagingJanitorDrive[] = [];
  for (const account of await repository.listAccounts()) {
    for (const storage of await repository.listConnectedStorages(account.id)) {
      if (storage.status !== "active") {
        drives.push({
          accountId: account.id,
          storageId: storage.id,
          status: storage.status,
          provider: storage.provider,
          tvCid: storage.tvCid,
          animeCid: storage.animeCid,
          executor: {},
        });
        continue;
      }
      if (!mayStart()) return [];
      try {
        const executor = await getWorkerStorageExecutor(account.id, storage.id);
        drives.push({
          accountId: account.id,
          storageId: storage.id,
          status: storage.status,
          provider: storage.provider,
          tvCid: storage.tvCid,
          animeCid: storage.animeCid,
          executor: {
            listChildDirectories: executor.listChildDirectories.bind(executor),
            listTree: executor.listTree.bind(executor),
            ...(executor.listSubdirectories ? { listSubdirectories: executor.listSubdirectories.bind(executor) } : {}),
            removeDirectory: async id => mayStart() ? executor.removeDirectory(id) : { removed: false },
          },
        });
      } catch (error) {
        console.error(
          `[patrol] staging janitor: executor for ${storage.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return drives;
}

async function seedDemoIfEmpty(targetRepository: WorkflowRepository): Promise<void> {
  const tracked = await targetRepository.listTrackedSeasonStates();
  if (tracked.length > 0) {
    return;
  }
  await seedDemoWorkflowRepository(targetRepository);
}

async function trackingTargetFromCandidateId(
  candidateId: string,
  accountIdOverride?: string,
): Promise<{
  title: MediaTitle;
  season: TrackedSeason;
  keyword: string;
  airDates?: ReadonlyMap<number, string>;
} | null> {
  const parsed = parseTvCandidateId(candidateId);
  if (!parsed) {
    return null;
  }

  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb") {
    const effectiveAccountId =
      accountIdOverride && accountIdOverride !== "acct_unauthenticated"
        ? accountIdOverride
        : await getCurrentAccountId();
    return prepareTrackingTarget({
      tmdbId: parsed.tmdbId,
      mediaType: "tv",
      seasonNumber: parsed.seasonNumber,
      includeAirDates: true,
      qualityPreference: defaultQuality(),
      storageDirectoryId: storageDirectoryIdForCandidate(candidateId),
      metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(getAccountScopedSettings(effectiveAccountId))),
    });
  }

  const candidate = findDemoCandidateById(candidateId);
  if (!candidate || candidate.mediaType !== "tv") {
    return null;
  }
  return targetFromSearchCandidate(candidate, parsed.seasonNumber, candidateId);
}

function targetFromSearchCandidate(
  candidate: MediaSearchCandidate,
  seasonNumber: number,
  candidateId: string,
): {
  title: MediaTitle;
  season: TrackedSeason;
  keyword: string;
} | null {
  const season = candidate.seasons.find((item) => item.seasonNumber === seasonNumber);
  if (!season) {
    return null;
  }
  const titleId = `tmdb_tv_${candidate.tmdbId}`;
  const title: MediaTitle = {
    id: titleId,
    tmdbId: candidate.tmdbId,
    type: "tv",
    title: candidate.title,
    originalTitle: candidate.originalTitle,
    year: candidate.year,
    aliases: candidate.originalTitle && candidate.originalTitle !== candidate.title ? [candidate.originalTitle] : [],
  };
  const trackedSeason: TrackedSeason = {
    id: candidateId,
    mediaTitleId: title.id,
    seasonNumber,
    // Freshly tracked = nothing obtained yet → "active" even for a 完结 show.
    // The bridge grades it "completed" only once fully obtained (see
    // workflow-v2-bridge bridgeSeason). Marking it completed on airing alone made
    // the patrol skip 完结剧-with-gaps forever.
    status: "active",
    qualityPreference: defaultQuality(),
    storageDirectoryId: storageDirectoryIdForCandidate(candidateId),
    totalEpisodes: season.episodeCount,
    latestAiredEpisode: season.latestAiredEpisode,
    latestAiredSource: "metadata",
  };
  return {
    title,
    season: trackedSeason,
    keyword: candidate.title.trim(), // quality NEVER in the keyword (search-methodology law)
  };
}

function parseSeriesCandidateId(candidateId: string): { tmdbId: number; seasonNumber?: number } | null {
  const match = /^tmdb_tv_(\d+)(?:_s(\d+))?$/.exec(candidateId);
  if (!match) return null;
  const tmdbId = Number(match[1]);
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return null;
  if (match[2] === undefined) return { tmdbId };
  const seasonNumber = Number(match[2]);
  return Number.isSafeInteger(seasonNumber) && seasonNumber >= 0 ? { tmdbId, seasonNumber } : null;
}

function parseTvCandidateId(candidateId: string): { tmdbId: number; seasonNumber: number } | null {
  const match = /^tmdb_tv_(\d+)_s(\d+)$/.exec(candidateId);
  if (!match) {
    return null;
  }
  return {
    tmdbId: Number(match[1]),
    seasonNumber: Number(match[2]),
  };
}

const unconfiguredResourceProvider: ResourceProvider = {
  search: async ({ keyword }) => ({
    id: `unconfigured_${randomUUID()}`,
    provider: "unconfigured",
    keyword,
    candidates: [],
    createdAt: new Date().toISOString(),
    sourceHealth: {
      status: "unhealthy",
      reason: "unreachable",
      errorCode: "NO_SEARCH_SOURCE",
      message: NO_SEARCH_SOURCE_MESSAGE,
    },
  }),
};

export async function getWorkerResourceProvider(
  settings?: ScopedSettingsReader,
  provider: string | readonly string[] = "pan115",
  accountId = settings?.accountId ?? (settings ? undefined : DEFAULT_ACCOUNT_ID),
  repository?: WorkflowRepository,
  options?: { readOnly?: boolean; signal?: AbortSignal | undefined; webTitles?: readonly string[] | undefined },
): Promise<ResourceProvider> {
  if (!isFakeWorkflowAdapter()) {
    settings ??= getAccountScopedSettings(accountId ?? DEFAULT_ACCOUNT_ID, repository);
    const allowedTypes = discoveryChannelsForStorageBrand(provider);
    if (allowedTypes.length === 0) return unconfiguredResourceProvider;
    const repo = repository ?? (accountId && accountId !== UNAUTHENTICATED_ACCOUNT_ID ? getWorkflowRepository() : undefined);
    const connectors = repo && accountId && accountId !== UNAUTHENTICATED_ACCOUNT_ID
      ? await readConnectorBindings(repo, accountId, item => item.enabled && installedCapabilities(item).media.some(c => allowedTypes.includes(c)))
      : [];
    const prowlarr = allowedTypes.includes("magnet") ? await getProwlarrConfig(settings) : { baseURL: undefined, apiKey: undefined };
    const writer = !options?.readOnly && repo && accountId ? { repo, accountId } : undefined;
    const selected = mediaProvider(discoverySources(connectors, prowlarr), allowedTypes, options?.signal, writer);
    const withWeb = (configured?: ResourceProvider) => accountId && accountId !== UNAUTHENTICATED_ACCOUNT_ID &&
      options?.webTitles?.length && canUseExaMcp()
      ? new ExaResourceProvider({ channels: allowedTypes, titles: options.webTitles, signal: options.signal, configured })
      : configured ?? unconfiguredResourceProvider;
    // A v1 magnet connector can use IMDb for some upstreams while still
    // accepting keyword-only searches. Match acquisition's verified identity.
    if (!selected || !options?.readOnly || !connectors.length) return withWeb(selected);
    const scoped = settings;
    return withWeb({ async search(input) {
      const context = input.mediaContext;
      if (context && !context.imdbId && connectors.some(binding => {
        if (missingSourceKey(binding)) return false;
        const { item } = binding;
        const { media, mediaQuery } = installedCapabilities(item);
        const excluded = queryExclusion(mediaQuery, input);
        if (excluded) return excluded.missing?.length === 1 && excluded.missing[0] === "imdbId";
        if (item.driver || (item.definition && !item.definition.request.fields.imdbId)) return false;
        return allowedTypes.includes("magnet") && media.includes("magnet");
      })) {
        options.signal?.throwIfAborted();
        try {
          const metadata = createTmdbMetadataProvider(await getTmdbAccesses(scoped));
          const { imdbId } = await metadata.getExternalIds(context.mediaType === "movie" ? "movie" : "tv", context.tmdbId);
          if (imdbId && /^tt[0-9]{7,12}$/.test(imdbId)) input = { ...input, mediaContext: { ...context, imdbId } };
        } catch { /* The provider reports the missing field; other sources remain eligible. */ }
        options.signal?.throwIfAborted();
      }
      return selected.search(input);
    } });
  }
  fakeResourceProvider ??= new FakeResourceProvider({
    keywordResults: {
      "翘楚 4K": [
        {
          title: "翘楚 S01E01-S01E12 4K",
        },
      ],
      "绝命毒师 4K": [
        {
          title: "绝命毒师 S01E01-S01E07 4K",
        },
      ],
    },
  });
  return fakeResourceProvider;
}

/** Opaque credential blob for token-auth brands (authKind "token"):
 *  光鸭 {accessToken,refreshToken,deviceId?}; 天翼 {sessionKey,accessToken,
 *  refreshToken,familySessionKey?}. Deliberately untyped here — each brand's
 *  client validates its own shape downstream. ⚠️ 天翼's durable identity lives at
 *  payload.meta.loginName, NOT in this blob: tokenHooks replaces the
 *  payload with blob+meta on every renewal, so a top-level loginName the client
 *  happens to include is transient and must not be relied on. */
type TokenCredential = Record<string, unknown>;

/** §7: the account's 115 credentials (cookie + category CIDs) from its
 *  connected_storages record. null when the account hasn't connected a 115 yet
 *  (then the worker falls back to the legacy env cookie / env CIDs). */
interface AccountStorageCredentials {
  id: string;
  /** The drive's brand — drives executor/probe/resource dispatch (tree model). */
  provider: string;
  status: "active" | "frozen";
  /** Cookie credential for cookie-auth brands (115/夸克). Empty for token-auth
   *  brands (光鸭/天翼), which carry their token blob in `credential` instead. */
  cookie: string;
  /** Token blob for token-auth brands (光鸭/天翼). null for cookie-auth brands. */
  credential: TokenCredential | null;
  epoch: number;
  rootCid: string | null;
  moviesCid: string | null;
  tvCid: string | null;
  animeCid: string | null;
}

/** Pull a drive's brand-appropriate credential out of its connected_storage
 *  payload. Cookie brands (115/夸克) store a cookie string; token brands (光鸭/
 *  天翼) store a token blob — routed by the registry's authKind (unregistered
 *  providers fall back to the cookie shape). Returns a presence flag the
 *  resolver uses the SAME way it used a non-empty cookie. */
function extractStorageCredential(
  provider: string,
  payload: unknown,
): { cookie: string; credential: TokenCredential | null } {
  const brand = isRegisteredStorageProvider(provider) ? getStorageBrand(provider) : null;
  if (brand?.authKind === "token") {
    // Token brands store an opaque credential blob. It counts as "connected" iff
    // every brand-required key (registry: requiredCredentialKeys) is a non-empty
    // string. Return the raw blob as-is (the brand client trims/validates the
    // rest downstream); any required key missing counts like an empty cookie.
    const blob = (payload ?? {}) as Record<string, unknown>;
    // A token brand with no requiredCredentialKeys is a REGISTRY MISCONFIG, not a
    // connected drive: `[].every(...)` is vacuously true, so without this guard any
    // payload (even {}) would silently pass. Require a non-empty key list.
    // A synced Tianyi drive intentionally lacks the IP-bound sessionKey.
    // The local client renews it from the durable tokens on demand.
    const requiredKeys = provider === "tianyi" ? ["accessToken", "refreshToken"] : brand.requiredCredentialKeys ?? [];
    const ok =
      requiredKeys.length > 0 &&
      requiredKeys.every((key) => typeof blob[key] === "string" && (blob[key] as string).trim().length > 0);
    return ok ? { cookie: "", credential: blob } : { cookie: "", credential: null };
  }
  const cookie = (payload as { cookie?: string } | null)?.cookie?.trim() ?? "";
  return { cookie, credential: null };
}

/** Build a fresh StorageExecutor for interactive playback URL resolution (`getDownloadUrl`).
 *  Reuses the canonical credential extraction and token-refresh persister (Guangya / Tianyi / PikPak)
 *  while zeroing 115's acquisition pacing delay so clicking Play starts instantaneously. */
export function createPlaybackExecutorForStorage(storage: ConnectedStorage): StorageExecutor {
  const { cookie, credential } = extractStorageCredential(storage.provider, storage.payload);
  const scopeCids = [storage.rootCid, storage.moviesCid, storage.tvCid, storage.animeCid].filter(
    (cid): cid is string => Boolean(cid),
  );
  const brand = isRegisteredStorageProvider(storage.provider) ? getStorageBrand(storage.provider) : null;
  return guardedStorage(createExecutorForBrand({
    provider: storage.provider,
    cookie,
    ...(credential !== null ? { credential } : {}),
    scopeCids,
    env: { ...process.env, MEDIA_TRACK_115_MIN_DELAY_MS: "1" },
    ...(brand?.authKind === "token"
      ? tokenHooks(storage.accountId, storage.id, storage.provider, { expectedEpoch: credentialEpoch(storage.payload) })
      : {}),
  }), repository);
}

/** Build a gently-paced StorageExecutor for bulk read-only library indexing (e.g.
 *  backfilling legacy `tracked_seasons.storageDirectoryId` into `episode_copies`).
 *  Uses safe 115 pacing (500ms) and a generous read-only API call ceiling (2000). */
export function createScanExecutorForStorage(storage: ConnectedStorage): StorageExecutor {
  const { cookie, credential } = extractStorageCredential(storage.provider, storage.payload);
  const scopeCids = [storage.rootCid, storage.moviesCid, storage.tvCid, storage.animeCid].filter(
    (cid): cid is string => Boolean(cid),
  );
  const brand = isRegisteredStorageProvider(storage.provider) ? getStorageBrand(storage.provider) : null;
  return guardedStorage(createExecutorForBrand({
    provider: storage.provider,
    cookie,
    ...(credential !== null ? { credential } : {}),
    scopeCids,
    env: {
      ...process.env,
      MEDIA_TRACK_115_MIN_DELAY_MS: process.env.MEDIA_TRACK_115_MIN_DELAY_MS ?? "500",
      MEDIA_TRACK_115_MAX_API_CALLS: "2000",
    },
    ...(brand?.authKind === "token"
      ? tokenHooks(storage.accountId, storage.id, storage.provider, { expectedEpoch: credentialEpoch(storage.payload) })
      : {}),
  }), repository);
}

/** 维护类写执行器：与扫描执行器同凭证/同作用域，115 节奏 500ms、API 上限 120。 */
export function createLibraryCleanupExecutorForStorage(storage: ConnectedStorage): StorageExecutor {
  const { cookie, credential } = extractStorageCredential(storage.provider, storage.payload);
  const scopeCids = [storage.rootCid, storage.moviesCid, storage.tvCid, storage.animeCid].filter(
    (cid): cid is string => Boolean(cid),
  );
  const brand = isRegisteredStorageProvider(storage.provider) ? getStorageBrand(storage.provider) : null;
  return guardedStorage(createExecutorForBrand({
    provider: storage.provider,
    cookie,
    ...(credential !== null ? { credential } : {}),
    scopeCids,
    env: {
      ...process.env,
      MEDIA_TRACK_115_MIN_DELAY_MS: process.env.MEDIA_TRACK_115_MIN_DELAY_MS ?? "500",
      MEDIA_TRACK_115_MAX_API_CALLS: "120",
    },
    ...(brand?.authKind === "token"
      ? tokenHooks(storage.accountId, storage.id, storage.provider, { expectedEpoch: credentialEpoch(storage.payload) })
      : {}),
  }), repository);
}

/**
 * Provision a drive's media tree (Mediary Scout/{Movies,TV,Anime}) under the
 * account root and return the CIDs. Uses an UNRESTRICTED bootstrap executor — a
 * fresh drive has no write scope yet, and the scope is meant to come FROM these
 * dirs (the catch-22 that left 115 drives stuck "目录待建"). Bounded, idempotent
 * (find-or-create, no deletes). 115 root and 夸克 root are both "0"; 光鸭 root is
 * ""; 天翼 personal-cloud root is "-11".
 */
async function provisionDriveCategoryDirs(
  provider: string,
  cookie: string,
  credential: TokenCredential | null,
  onCredentialRefresh?: (blob: unknown) => Promise<void>,
  rotateGuangYa?: GuangYaRotation,
  rotatePikPak?: PikPakRotation,
): Promise<{ rootCid: string; moviesCid: string; tvCid: string; animeCid: string }> {
  // Per-brand provisioning root is DATA in the registry ("0"/"0"/""/"-11"), not
  // logic — one lookup drives every arm below (was hardcoded per branch).
  const brand = getStorageBrand(provider);
  const baseParentId = brand.provisionRootId;
  // Dispatch on authKind (registry) so ANY token brand takes the credential path —
  // a future token brand won't silently fall through to the cookie path. Cookie
  // brands then split on the family: 115 has its own executor; 阿里云盘族 (夸克/UC)
  // shares one, so `provider` is passed straight through. Hardcoding "quark" here
  // (the pre-UC form) dropped a UC drive into the 115 bootstrap — wrong protocol,
  // and the provision silently failed, leaving the drive with no CIDs.
  let executor: StorageExecutor;
  if (brand.authKind === "token") {
    executor = createExecutorForBrand({ provider, credential: credential ?? {}, scopeCids: [],
      ...(onCredentialRefresh && { onCredentialRefresh }), ...(rotateGuangYa && { rotateGuangYa }), ...(rotatePikPak && { rotatePikPak }) });
  } else if (provider === "pan115") {
    executor = createBootstrapPan115CookieStorageExecutor({ cookie });
  } else {
    executor = createExecutorForBrand({ provider, cookie, scopeCids: [] });
  }
  return provisionCategoryDirs({
    baseParentId,
    ...customDirNamesFromEnv(process.env),
    storage: {
      listChildDirs: (parentId: string) => executor.listChildDirectories(parentId),
      createDirectory: (dir) => guardedStorage(executor, repository).createDirectory(dir),
    },
  });
}

// Instrumentation and Next route handlers have separate module graphs. Keep
// only pending exchanges and bind every waiter to its repository and partition.
const hostRefreshCode = "DRIVE_HOST_REFRESH_REQUIRED";
const requiresHostRefresh = (err: unknown) => err instanceof Error && "code" in err && err.code === hostRefreshCode;
type RotatingTokens = PikPakTokens & { deviceId?: string };
type PendingRotation = {
  provider: string;
  accountId: string;
  storageId: string;
  forget: () => void;
  epoch: number;
  partition: AbortSignal | undefined;
  refreshToken: string;
  promise?: Promise<{ tokens: RotatingTokens; epoch: number; adopted?: boolean; syncedFromPeer?: boolean }>;
  retryWrite?: () => Promise<void>;
  unpublished?: RotatingTokens;
  releaseHandoff?: () => void;
  retryTimer?: ReturnType<typeof setTimeout>;
};
const driveRotations = (globalThis as typeof globalThis & {
  __mediaryDriveRotations?: WeakMap<WorkflowRepository, Map<string, PendingRotation>>;
}).__mediaryDriveRotations ??= new WeakMap<WorkflowRepository, Map<string, PendingRotation>>();

/**
 * Build the persist hook handed to a token-auth executor/probe (光鸭/天翼/PikPak): when
 * the brand client rotates its credential (光鸭 token refresh on 401; 天翼会话
 * 续期), write the WHOLE refreshed blob back into this drive's connected_storage
 * payload so the next run starts from the fresh credential. Brand-agnostic — the
 * blob is persisted as-is (光鸭 passes {accessToken,refreshToken,deviceId}; 天翼
 * passes {sessionKey,accessToken,refreshToken,familySessionKey,loginName}), with
 * the row's existing `meta` preserved. ⚠️ Invariant: the persister REPLACES the
 * payload with blob+meta, so anything durable that isn't the rotating credential
 * MUST live under `payload.meta` (天翼's durable loginName sits at meta.loginName;
 * a top-level loginName in the renewal blob is transient). An incomplete blob
 * (missing the brand's required keys per extractStorageCredential) is never
 * persisted — it would silently turn the drive into "not connected". Re-reads
 * the row at call time to keep its CIDs/label (mirrors the cookie-refresh upsert
 * in connectGuangYa). Never publish a rotated pair before the durable write.
 */
function tokenHooks(
  accountId: string,
  storageId: string,
  provider: string,
  guard: { expectedEpoch: number; syncedFromPeer?: boolean },
  targetRepository?: WorkflowRepository,
) {
  const boundRepository = targetRepository ?? getWorkflowRepository();
  const managed = managedFor(boundRepository);
  const partition = managed?.signal;
  const onCredentialRefresh = async (creds: unknown, writer = guard) => withMediarySyncAccountLock(accountId, async () => {
    try {
      partition?.throwIfAborted();
      const blob = (creds ?? {}) as Record<string, unknown>;
      const activeRepository = boundRepository;
      const drive = (await activeRepository.listConnectedStorages(accountId)).find((s) => s.id === storageId);
      if (!drive || drive.provider !== provider || credentialEpoch(drive.payload) !== writer.expectedEpoch) {
        throw new Error("Drive credential changed");
      }
      // Guard: never replace the payload with a blob missing the brand's required
      // keys — a buggy/partial refresh would otherwise silently disconnect the
      // drive (extractStorageCredential → null: no freeze, no error, just gone).
      if (!extractStorageCredential(drive.provider, blob).credential) {
        throw new Error("Incomplete refreshed credential");
      }
      const payload = refreshedTokenPayload(provider, blob, objectValue(drive.payload));
      partition?.throwIfAborted();
      await activeRepository.upsertConnectedStorage({
        id: drive.id,
        accountId,
        provider: drive.provider,
        providerUid: drive.providerUid,
        label: drive.label,
        payload,
        rootCid: drive.rootCid,
        moviesCid: drive.moviesCid,
        tvCid: drive.tvCid,
        animeCid: drive.animeCid,
        createdAt: drive.createdAt,
      });
      writer.expectedEpoch = payload.meta.credentialEpoch;
      // Push the durable pair immediately so
      // read-only viewers and TVs never stay stuck on an expired accessToken.
      wakeProgressSync(activeRepository, accountId);
    } catch {
      if (provider === "guangya" || provider === "pikpak") throw new Error(`${provider.toUpperCase()}_TRANSIENT: token persistence failed`);
      console.error(`[media-track] ${provider} token refresh persist failed`);
    }
  });
  const peer: GuangYaRotation["peer"] = async deviceId => {
    partition?.throwIfAborted();
    const drive = (await boundRepository.listConnectedStorages(accountId)).find(row => row.id === storageId);
    partition?.throwIfAborted();
    if (!drive || drive.provider !== provider) throw new Error("Drive changed");
    const payload = objectValue(drive.payload);
    const epoch = credentialEpoch(payload);
    if (epoch <= guard.expectedEpoch) return null;
    if (payload.deviceId !== deviceId || !hasUsableCredential(provider, payload)) throw new Error("Drive identity changed");
    guard.expectedEpoch = epoch;
    return { accessToken: String(payload.accessToken), refreshToken: String(payload.refreshToken), deviceId };
  };
  const exchangeGrant = async (refreshToken: string, deviceId: string | undefined, exchange: () => Promise<RotatingTokens>) => {
    partition?.throwIfAborted();
    const key = JSON.stringify([accountId, provider, storageId, guard.expectedEpoch]);
    const rotations = driveRotations.get(boundRepository) ?? new Map<string, PendingRotation>();
    driveRotations.set(boundRepository, rotations);
    const pending = rotations.get(key);
    const same = pending && pending.partition === partition && pending.epoch === guard.expectedEpoch &&
      pending.refreshToken === refreshToken;
    if (pending && !same && !pending.partition?.aborted) throw new Error("Drive rotation changed");
    const entry: PendingRotation = same ? pending : {
      accountId, provider, storageId, partition, epoch: guard.expectedEpoch, refreshToken,
      forget() {
        if (rotations.get(key) === entry) rotations.delete(key);
        partition?.removeEventListener("abort", entry.forget);
        entry.releaseHandoff?.();
        delete entry.releaseHandoff;
        clearTimeout(entry.retryTimer);
        delete entry.retryWrite;
        delete entry.unpublished;
      },
    };
    const rotate = async () => {
      const drive = (await boundRepository.listConnectedStorages(accountId)).find(row => row.id === storageId);
      partition?.throwIfAborted();
      if (!drive || drive.provider !== provider) {
        entry.forget();
        throw new Error("Drive changed");
      }
      const payload = objectValue(drive.payload);
      const epoch = credentialEpoch(payload);
      if (epoch > entry.epoch && (provider !== "guangya" || payload.deviceId === deviceId) && hasUsableCredential(provider, payload)) {
        // A sibling committed between the peer lookup and slot acquisition.
        delete entry.unpublished;
        return { tokens: { accessToken: String(payload.accessToken), refreshToken: String(payload.refreshToken), ...(deviceId && { deviceId }) }, epoch, adopted: true };
      }
      if (epoch !== entry.epoch || String(payload.refreshToken).trim() !== refreshToken) {
        delete entry.unpublished;
        throw new Error("Drive credential changed");
      }
      if (!await canRefreshCinemaDrive(accountId, storageId, boundRepository)) {
        // A viewer waking from sleep can pull a fresh Sync pair from the host before failing playback,
        // while never rotating a shared grant itself.
        if (await tryRefreshDriveCredentialFromSyncBeforeFreeze(storageId, entry.epoch, { repo: boundRepository, accountId })) {
          const pulled = (await boundRepository.listConnectedStorages(accountId)).find(row => row.id === storageId);
          partition?.throwIfAborted();
          const pulledPayload = pulled && pulled.provider === provider ? objectValue(pulled.payload) : null;
          const pulledEpoch = pulledPayload ? credentialEpoch(pulledPayload) : 0;
          if (pulledPayload && pulledEpoch > entry.epoch && (provider !== "guangya" || pulledPayload.deviceId === deviceId) && hasUsableCredential(provider, pulledPayload)) {
            delete entry.unpublished;
            return {
              tokens: { accessToken: String(pulledPayload.accessToken), refreshToken: String(pulledPayload.refreshToken), ...(deviceId && { deviceId }) },
              epoch: pulledEpoch,
              adopted: true,
              syncedFromPeer: true,
            };
          }
        }
        throw Object.assign(new Error(hostRefreshCode), { code: hostRefreshCode });
      }
      let shared = false;
      if (managed?.attached && managed.role === "host") {
        const modes = objectValue(await boundRepository.getAccountSetting(accountId, DRIVE_MODES_KEY)) as DriveModes;
        shared = credentialMode(modes, storageId, portableDriveKey(provider, drive.providerUid)) === "synced";
      }
      partition?.throwIfAborted();
      // A failed write must retry this pair, not spend the old grant again.
      if (shared && managed) entry.releaseHandoff ??= managed.holdCredentialHandoff();
      const writer = { expectedEpoch: entry.epoch };
      const tokens = entry.unpublished ?? await exchange();
      if (provider === "pikpak" && parsePikPakUid(tokens.accessToken) !== drive.providerUid) {
        throw new Error("PIKPAK_REFRESH_IDENTITY_CHANGED");
      }
      partition?.throwIfAborted();
      if (tokens.accessToken !== payload.accessToken || tokens.refreshToken !== payload.refreshToken) {
        entry.unpublished = tokens;
        await onCredentialRefresh(tokens, writer);
        delete entry.unpublished;
      }
      return { tokens, epoch: writer.expectedEpoch };
    };
    const run = () => {
      if (entry.promise) return entry.promise;
      const work = managed ? managed.duringCredentialRotation(rotate, managed.signal) : rotate();
      clearTimeout(entry.retryTimer);
      entry.promise = work.finally(() => {
        delete entry.promise;
        if (!entry.unpublished || partition?.aborted) return entry.forget();
        // Standalone and local viewer logins have no host probe tick.
        // Retry only the unpublished write, never a fresh provider exchange.
        entry.retryTimer = setTimeout(() => { void entry.retryWrite?.().catch(() => undefined); }, 15_000);
        entry.retryTimer.unref?.();
      });
      return entry.promise;
    };
    if (!same) {
      rotations.set(key, entry);
      partition?.addEventListener("abort", entry.forget, { once: true });
      entry.retryWrite = async () => { if (entry.unpublished) await run(); };
    }
    const result = await run();
    partition?.throwIfAborted();
    // Legacy drives can start with no pinned Did. A sibling generated a
    // different Did, so rebuild that client against the newly pinned row.
    if (result.tokens.deviceId !== deviceId) throw new Error("Reload the refreshed drive identity");
    guard.expectedEpoch = result.epoch;
    if (result.syncedFromPeer) guard.syncedFromPeer = true;
    return result.adopted ? { ...result.tokens, adopted: true } : result.tokens;
  };
  const rotateGuangYa: GuangYaRotation = {
    peer,
    exchange: async (refreshToken, deviceId, exchange) => ({ ...await exchangeGrant(refreshToken, deviceId, exchange), deviceId }),
  };
  const rotatePikPak: PikPakRotation = async (refreshToken, exchange) => {
    const granted = await exchangeGrant(refreshToken, undefined, exchange);
    return {
      accessToken: granted.accessToken,
      refreshToken: granted.refreshToken,
      ...("adopted" in granted && granted.adopted ? { adopted: true } : {}),
    };
  };
  return { onCredentialRefresh, ...(provider === "guangya" && { rotateGuangYa }), ...(provider === "pikpak" && { rotatePikPak }) };
}

function refreshedTokenPayload(provider: string, blob: TokenCredential, previous: Record<string, unknown>) {
  const incomingDeviceId = typeof (blob as Record<string, unknown>).deviceId === "string"
    ? String((blob as Record<string, unknown>).deviceId).trim()
    : "";
  const prevDeviceId = typeof previous.deviceId === "string" ? previous.deviceId.trim() : "";
  return {
    ...(provider === "tianyi" && typeof previous.sson === "string" ? { sson: previous.sson } : {}),
    ...blob,
    ...(provider === "guangya" && !incomingDeviceId && prevDeviceId ? { deviceId: prevDeviceId } : {}),
    meta: { ...objectValue(previous.meta), credentialEpoch: credentialEpoch(previous) + 1 },
  };
}

const ROTATING_TOKEN_KEEPALIVE_INTERVAL_MS = 30 * 60 * 1000;
const ROTATING_TOKEN_EXPIRY_SKEW_MS = 10 * 60 * 1000;
const ROTATING_TOKEN_EXPIRY_SAFETY_MARGIN_MS = 60_000;
const ROTATING_TOKEN_BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, ROTATING_TOKEN_KEEPALIVE_INTERVAL_MS] as const;

function clampRotatingRetryAt(nowMs: number, expMs: number | null, backoffMs: number): number {
  const rawNext = nowMs + backoffMs;
  if (expMs === null || expMs <= nowMs) return rawNext;
  const ceiling = expMs - ROTATING_TOKEN_EXPIRY_SAFETY_MARGIN_MS;
  if (ceiling > nowMs) return Math.min(rawNext, ceiling);
  // Already inside the final safety minute before expiry: retry strictly before `expMs` without spinning.
  return Math.min(rawNext, Math.max(nowMs + 15_000, expMs - 5_000));
}
const rotatingTokenSchedule = new Map<string, { nextCheckAt: number; backoffStep: number; lastAttemptedExpMs: number | null }>();

export function parseJwtExpMs(token: string): number | null {
  const seg = token.split(".")[1];
  if (!seg) return null;
  try {
    const padded = seg.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(seg.length / 4) * 4, "=");
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 0
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

/**
 * Host-side bounded keepalive for shared rotating-token drives (`guangya` / `tianyi` / `pikpak`).
 * Viewers/TVs are read-only consumers and cannot safely burn single-use refresh tokens,
 * so the host refreshes expiring access tokens proactively, persists the bumped
 * `credentialEpoch` (preserving `deviceId`), wakes Sync immediately, and freezes only
 * on authoritative auth failures so Web and TV report identical login health.
 */
export async function keepaliveRotatingDriveTokens(
  accountId: string = DEFAULT_ACCOUNT_ID,
  opts?: {
    force?: boolean;
    nowMs?: number;
    repository?: WorkflowRepository;
    probe?: (
      drive: ConnectedStorage,
      credential: TokenCredential | null,
      onCredentialRefresh: (creds: unknown) => Promise<void>,
    ) => Promise<void>;
    onFreeze?: (storageId: string, reason: string, failedEpoch: number, accountId: string) => Promise<boolean>;
  },
): Promise<Array<{ storageId: string; provider: string; outcome: "skipped" | "ok" | "transient" | "frozen" }>> {
  const nowMs = opts?.nowMs ?? Date.now();
  const repo = opts?.repository ?? getWorkflowRepository();
  const managed = managedFor(repo);
  const partition = managed?.signal;
  if (partition?.aborted) return [];
  // Only the active cinema host (or a standalone instance) may rotate shared tokens.
  if (managed?.attached && managed.role !== "host") return [];
  const rawModes = await repo.getAccountSetting(accountId, DRIVE_MODES_KEY);
  const modes = objectValue(rawModes) as DriveModes;
  const pendingWrites = Array.from(driveRotations.get(repo)?.values() ?? []);
  const drives = await repo.listConnectedStorages(accountId);
  const retried = new Map<string, boolean>();
  for (const entry of pendingWrites) {
    if (entry.accountId !== accountId || entry.promise) continue;
    const drive = drives.find(row => row.id === entry.storageId && row.provider === entry.provider);
    if (!drive || entry.partition !== partition || credentialEpoch(drive.payload) !== entry.epoch ||
        String(objectValue(drive.payload).refreshToken).trim() !== entry.refreshToken) {
      entry.forget();
    } else if (entry.retryWrite && entry.unpublished) {
      // A failed durable write must not wait for another 401 or probe. It
      // also applies to frozen or local-only logins, without unfreezing them.
      try { await entry.retryWrite(); retried.set(drive.id, true); }
      catch { retried.set(drive.id, false); }
    }
  }
  const results: Array<{ storageId: string; provider: string; outcome: "skipped" | "ok" | "transient" | "frozen" }> = [];
  for (const drive of drives) {
    if (partition?.aborted) break;
    if (retried.has(drive.id)) {
      results.push({ storageId: drive.id, provider: drive.provider, outcome: retried.get(drive.id) ? "ok" : "transient" });
      continue;
    }
    if (drive.status !== "active" || (drive.provider !== "guangya" && drive.provider !== "tianyi" && drive.provider !== "pikpak")) continue;
    const driveKey = portableDriveKey(drive.provider, drive.providerUid);
    if (credentialMode(modes, drive.id, driveKey) === "local_override") {
      results.push({ storageId: drive.id, provider: drive.provider, outcome: "skipped" });
      continue;
    }
    const { credential } = extractStorageCredential(drive.provider, drive.payload);
    if (!credential) {
      results.push({ storageId: drive.id, provider: drive.provider, outcome: "skipped" });
      continue;
    }
    const accessToken = typeof (credential as Record<string, unknown>).accessToken === "string"
      ? String((credential as Record<string, unknown>).accessToken)
      : "";
    const jwtToken = drive.provider === "guangya" || drive.provider === "pikpak";
    const expMs = jwtToken ? parseJwtExpMs(accessToken) : null;
    const expiringSoon = expMs !== null && expMs - nowMs <= ROTATING_TOKEN_EXPIRY_SKEW_MS;
    const prevSchedule = rotatingTokenSchedule.get(drive.id);
    // Allow one proactive refresh per expiring JWT window, then obey nextCheckAt/backoff
    // so the 10-minute skew window never hammers validateToken every 15s tick.
    const freshExpiryWindow = expiringSoon && prevSchedule?.lastAttemptedExpMs !== expMs;
    if (!opts?.force && !freshExpiryWindow && prevSchedule && nowMs < prevSchedule.nextCheckAt) {
      results.push({ storageId: drive.id, provider: drive.provider, outcome: "skipped" });
      continue;
    }
    const initialEpoch = credentialEpoch(drive.payload);
    const guard = { expectedEpoch: initialEpoch };
    const hooks = tokenHooks(accountId, drive.id, drive.provider, guard, repo);
    try {
      if (opts?.probe) {
        await opts.probe(drive, credential, hooks.onCredentialRefresh);
      } else if (drive.provider === "pikpak" && expiringSoon) {
        await new PikPakClient({
          accessToken, refreshToken: String(credential.refreshToken),
          ...(hooks.rotatePikPak && { rotate: hooks.rotatePikPak }),
        }).refreshAccessToken();
      } else if (drive.provider === "guangya" && expiringSoon) {
        const blob = credential as { accessToken?: string; refreshToken?: string; deviceId?: string };
        await new GuangYaClient({
          accessToken: blob.accessToken ?? "",
          refreshToken: blob.refreshToken ?? "",
          ...(blob.deviceId === undefined ? {} : { deviceId: blob.deviceId }),
          ...(hooks.rotateGuangYa && { rotate: hooks.rotateGuangYa }),
        }).refreshAccessToken();
      } else {
        await probeStorageConnection(drive.provider, "", drive.rootCid, credential, hooks);
      }
      if (partition?.aborted) {
        results.push({ storageId: drive.id, provider: drive.provider, outcome: "skipped" });
        continue;
      }
      const rotated = guard.expectedEpoch > initialEpoch;
      let nextExpMs = expMs;
      if (rotated && jwtToken) {
        const refreshedRow = (await repo.listConnectedStorages(accountId)).find(d => d.id === drive.id);
        const refreshedCred = refreshedRow && extractStorageCredential(refreshedRow.provider, refreshedRow.payload).credential;
        const refreshedToken = refreshedCred && typeof (refreshedCred as Record<string, unknown>).accessToken === "string"
          ? String((refreshedCred as Record<string, unknown>).accessToken)
          : "";
        nextExpMs = refreshedToken ? parseJwtExpMs(refreshedToken) : null;
      }
      if (expiringSoon && !rotated) {
        const step = Math.min((prevSchedule?.backoffStep ?? -1) + 1, ROTATING_TOKEN_BACKOFF_MS.length - 1);
        rotatingTokenSchedule.set(drive.id, {
          nextCheckAt: clampRotatingRetryAt(nowMs, expMs, ROTATING_TOKEN_BACKOFF_MS[step]!),
          backoffStep: step,
          lastAttemptedExpMs: expMs,
        });
      } else {
        const targetAt = nextExpMs !== null
          ? Math.min(nowMs + ROTATING_TOKEN_KEEPALIVE_INTERVAL_MS, Math.max(nowMs + 60_000, nextExpMs - ROTATING_TOKEN_EXPIRY_SKEW_MS))
          : nowMs + ROTATING_TOKEN_KEEPALIVE_INTERVAL_MS;
        rotatingTokenSchedule.set(drive.id, {
          nextCheckAt: targetAt,
          backoffStep: 0,
          lastAttemptedExpMs: rotated ? nextExpMs : expMs,
        });
      }
      results.push({ storageId: drive.id, provider: drive.provider, outcome: "ok" });
    } catch (error) {
      if (partition?.aborted) {
        results.push({ storageId: drive.id, provider: drive.provider, outcome: "skipped" });
        continue;
      }
      const brand = isRegisteredStorageProvider(drive.provider) ? getStorageBrand(drive.provider) : null;
      if (brand?.isAuthError(error)) {
        const reason = drive.provider === "pikpak" ? "PikPak 登录已失效，请重新扫码授权。" : "网盘登录已失效";
        const froze = opts?.onFreeze
          ? await opts.onFreeze(drive.id, reason, guard.expectedEpoch, accountId)
          : await freezeConnectedStorage(drive.id, reason, guard.expectedEpoch, accountId, repo);
        if (froze) {
          rotatingTokenSchedule.delete(drive.id);
          results.push({ storageId: drive.id, provider: drive.provider, outcome: "frozen" });
        } else {
          const step = Math.min((prevSchedule?.backoffStep ?? -1) + 1, ROTATING_TOKEN_BACKOFF_MS.length - 1);
          rotatingTokenSchedule.set(drive.id, {
            nextCheckAt: clampRotatingRetryAt(nowMs, expMs, ROTATING_TOKEN_BACKOFF_MS[step]!),
            backoffStep: step,
            lastAttemptedExpMs: expMs,
          });
          results.push({ storageId: drive.id, provider: drive.provider, outcome: "transient" });
        }
      } else {
        const step = Math.min((prevSchedule?.backoffStep ?? -1) + 1, ROTATING_TOKEN_BACKOFF_MS.length - 1);
        rotatingTokenSchedule.set(drive.id, {
          nextCheckAt: clampRotatingRetryAt(nowMs, expMs, ROTATING_TOKEN_BACKOFF_MS[step]!),
          backoffStep: step,
          lastAttemptedExpMs: expMs,
        });
        results.push({ storageId: drive.id, provider: drive.provider, outcome: "transient" });
      }
    }
  }
  return results;
}

function hasUsableStorageCredential(storage: { provider: string; payload: unknown }): boolean {
  const { cookie, credential } = extractStorageCredential(storage.provider, storage.payload);
  return Boolean(cookie || credential);
}

/** Pick the default drive for an account when no explicit `connectedStorageId` is
 *  passed: first active registered drive with a valid credential, then any
 *  registered drive with a valid credential. */
function pickDefaultConnectedStorage<
  T extends { id: string; provider: string; status: "active" | "frozen"; payload: unknown },
>(storages: readonly T[]): T | undefined {
  const registered = storages.filter((storage) => isRegisteredStorageProvider(storage.provider));
  return (
    registered.find((storage) => storage.status === "active" && hasUsableStorageCredential(storage)) ??
    registered.find((storage) => hasUsableStorageCredential(storage))
  );
}

/** The drive an unbound run of this account lands on — the same pick as
 *  getAccountStorageCredentials(accountId, null), without its credential checks
 *  or directory provisioning. Used only as the patrol's per-drive key. */
async function defaultDriveIdOf(accountId: string): Promise<string | null> {
  const storages = await getWorkflowRepository().listConnectedStorages(accountId);
  const picked = pickDefaultConnectedStorage(storages);
  if (picked) {
    return picked.id;
  }
  const registered = storages.filter((storage) => isRegisteredStorageProvider(storage.provider));
  return registered.find((storage) => storage.status === "active")?.id ?? registered[0]?.id ?? null;
}

async function getAccountStorageCredentials(
  accountId: string,
  connectedStorageId?: string | null,
  options?: { strictId?: boolean },
): Promise<AccountStorageCredentials | null> {
  try {
    const storages = await getWorkflowRepository().listConnectedStorages(accountId);
    // Tree model: when a specific drive is pinned (the run's connected_storage_id),
    // resolve THAT drive if it is still bound; if that drive was later unbound or
    // re-bound under a new storageId, fall back to the account's default active
    // drive unless the caller requested strictId (e.g. testConnection on a card).
    const explicit = connectedStorageId
      ? storages.find((storage) => storage.id === connectedStorageId && isRegisteredStorageProvider(storage.provider))
      : undefined;
    const drive =
      connectedStorageId && options?.strictId
        ? explicit
        : (explicit ?? pickDefaultConnectedStorage(storages));
    if (!drive) {
      return null;
    }
    let { cookie, credential } = extractStorageCredential(drive.provider, drive.payload);
    let epoch = credentialEpoch(drive.payload);
    // No usable credential (no cookie for 115/夸克, no token blob for 光鸭/天翼)
    // → treat as not-connected, exactly like the old empty-cookie guard.
    if (!cookie && !credential) {
      return null;
    }
    let { rootCid, moviesCid, tvCid, animeCid } = drive;
    // Self-heal: a live-mode drive with missing category CIDs (e.g. connect-time
    // provisioning was skipped/failed → "目录待建") gets provisioned on first use,
    // so the queued acquisition just proceeds — no manual rebind. Idempotent;
    // persisted so subsequent runs skip. Best-effort: a failure leaves the CIDs
    // null and the scoped executor still fails loud (surfaced, not silent).
    const liveMode = process.env.MEDIA_TRACK_STORAGE_ADAPTER === "115";
    if (liveMode && drive.status === "active" && !(rootCid && moviesCid && tvCid && animeCid) &&
        await canManageCinema(accountId, getWorkflowRepository())) {
      let latestBlob: TokenCredential | null = null;
      let provisioned: Awaited<ReturnType<typeof provisionDriveCategoryDirs>> | undefined;
      try {
        const hooks = tokenHooks(accountId, drive.id, drive.provider, { expectedEpoch: epoch });
        provisioned = await provisionDriveCategoryDirs(drive.provider, cookie, credential, async refreshed => {
          const blob = objectValue(refreshed);
          if (extractStorageCredential(drive.provider, blob).credential) latestBlob = blob;
        }, hooks.rotateGuangYa, hooks.rotatePikPak);
        console.log(`[media-track] auto-provisioned ${drive.provider} dirs`);
      } catch {
        console.error(`[media-track] auto-provision failed for ${drive.provider}`);
      }
      // A refresh token can be consumed before a later directory fails. Persist
      // the refresh independently of the CIDs, without overwriting a newer pull.
      const latest = await withMediarySyncAccountLock(accountId, async () => {
        const repository = getWorkflowRepository();
        const current = await repository.findConnectedStorageByUid(drive.provider, drive.providerUid);
        if (current?.id !== drive.id || current.accountId !== accountId) return null;
        const previous = objectValue(current.payload);
        const rotated = latestBlob !== null && credentialEpoch(previous) === epoch;
        const payload = rotated ? refreshedTokenPayload(drive.provider, latestBlob!, previous) : current.payload;
        const next = { ...current, ...provisioned, payload };
        if (rotated || provisioned) await repository.upsertConnectedStorage(next);
        return next;
      });
      if (!latest) return null;
      ({ rootCid, moviesCid, tvCid, animeCid } = latest);
      ({ cookie, credential } = extractStorageCredential(drive.provider, latest.payload));
      epoch = credentialEpoch(latest.payload);
    }
    return {
      id: drive.id,
      provider: drive.provider,
      status: drive.status,
      cookie,
      credential,
      epoch,
      rootCid,
      moviesCid,
      tvCid,
      animeCid,
    };
  } catch (error) {
    console.error(`[media-track] failed to load storage credentials for ${accountId}: ${String(error)}`);
    return null;
  }
}

/**
 * §7 P0: the worker resolves the 115 executor from the run's account credentials
 * (connected_storages.payload.cookie) instead of the global env cookie. Single-
 * user is unchanged: the migrated default-account cookie is byte-identical to the
 * env one. Falls back to the env cookie when the account has no 115 connection
 * (fresh deploy before QR connect, or the legacy env-only path).
 */
/**
 * Resolve the drive a queued acquisition lands on (the active workspace): the
 * explicit storage when given (the page's /w/<id> workspace), else the account's
 * earliest (primary) drive. Also reports whether that drive is frozen so the
 * queue entrypoints can refuse — a frozen drive (cookie died) must not accept
 * acquisition until re-bound. id is null when the account has no 115 drive yet.
 */
export async function resolveQueueStorage(
  accountId: string,
  explicitConnectedStorageId?: string | null,
  repository?: WorkflowRepository,
): Promise<{ id: string | null; frozen: boolean; unknown: boolean; provider: string | null }> {
  try {
    const repo = repository ?? getWorkflowRepository();
    const storages = (await repo.listConnectedStorages(accountId)).filter(
      (storage) => isRegisteredStorageProvider(storage.provider),
    );
    const order = await getAccountDriveOrder(accountId, repo);
    const ordered = sortDrivesByOrder(storages, order);
    if (!explicitConnectedStorageId) {
      const firstActive = ordered.find((s) => s.status !== "frozen" && hasUsableCredential(s.provider, s.payload))
        ?? ordered.find((s) => s.status !== "frozen");
      if (firstActive) {
        return { id: firstActive.id, frozen: false, unknown: false, provider: firstActive.provider };
      }
      const firstFrozen = ordered[0];
      if (firstFrozen) {
        return { id: firstFrozen.id, frozen: true, unknown: false, provider: firstFrozen.provider };
      }
    }
    const choice = resolveQueueStorageChoice(ordered, explicitConnectedStorageId);
    return { ...choice, provider: ordered.find((storage) => storage.id === choice.id)?.provider ?? null };
  } catch {
    // Fail closed: transient DB errors must not queue unscoped or drop an
    // explicit workspace pin (would land on the wrong drive).
    return { id: null, frozen: false, unknown: true, provider: null };
  }
}

/** Refusal for a queue/reserve action on a drive whose login died: re-scan THAT brand. */
export function frozenDriveMessage(provider: string | null, action: "获取" | "预定"): string {
  const label = provider ? getStorageBrand(provider).label : "网盘";
  return `该网盘已掉线，请重新扫码绑定同一个${label}后再${action}。`;
}

/** Resolve the storage refusal first so a connector error never masks a drive issue. */
export async function checkQueueDiscovery(
  repo: DiscoveryEligibilityRepository,
  accountId: string,
  workspace: Awaited<ReturnType<typeof resolveQueueStorage>>,
  pinnedStorageId?: string | null,
  origin: "user" | "patrol" = "user",
): Promise<{ status: "unsupported"; message: string; code?: DiscoveryEligibilityFailureCode } | null> {
  if (workspace.unknown) return { status: "unsupported", message: "网盘工作区不可用（未找到或暂时无法访问），请刷新后重试。" };
  if (workspace.frozen) return { status: "unsupported", code: "drive_unavailable", message: frozenDriveMessage(workspace.provider, "获取") };
  if (isFakeWorkflowAdapter()) return null;
  if (!workspace.id && (pinnedStorageId || !hasUsableLegacyEnv115(accountId, await repo.listConnectedStorages(accountId), process.env))) {
    return { status: "unsupported", code: "drive_unavailable", message: NO_CONNECTED_DRIVE_MESSAGE };
  }
  const eligibility = await resolveDiscoveryEligibility(repo, accountId, {
    expectedStorageId: workspace.id,
    ...(pinnedStorageId && workspace.provider ? { targetStorageProvider: workspace.provider } : {}),
  });
  if (eligibility.eligible || (origin === "user" && eligibility.code !== "drive_unavailable" && canUseExaMcp())) return null;
  return { status: "unsupported", code: eligibility.code, message: eligibility.message };
}

type LocalReplaceResult = Awaited<ReturnType<typeof queueReplaceRequest<string>>>;

function replacementAdmission(repo: WorkflowRepository): ReplacementAcquisitionGuard {
  const discovery = buildReplacementDiscoveryGuard(repo);
  return async work => {
    const blocked = await discovery(work);
    if (!blocked.allowed) return blocked;
    const missing = await acquireLlmPreflightError({ settings: getAccountScopedSettings(work.accountId, repo) });
    return missing ? { allowed: false, message: missing, code: "llm_not_configured" } : { allowed: true };
  };
}

export async function queueReplaceForWork(repo: WorkflowRepository, work: UserMessageScope, options?: {
  automatic?: boolean; messageId?: string; runLocal?: () => Promise<LocalReplaceResult>;
  seasonNumber?: number; episodeTags?: readonly string[];
}) {
  const runLocal = options?.runLocal ?? (() => queueReplaceRequest({ repository: repo, work, origin: "user",
    checkAcquisition: replacementAdmission(repo) }));
  return routeMediarySyncAcquisition({ repo, accountId: work.accountId, storageId: work.drive || null, runLocal,
    prepare: async () => {
      const state = (await repo.listTrackedSeasonStates({ accountId: work.accountId, connectedStorageId: work.drive || null }))
        .find(s => userMessageDrive(s.connectedStorageId) === work.drive && s.title.id === work.titleKey &&
          (options?.seasonNumber === undefined || options.seasonNumber === s.season.seasonNumber));
      if (!state) return null;
      const { title, season } = state;
      return { op: "replace", target: { mediaType: title.type, tmdbId: title.tmdbId, title: title.title, candidateId: title.id,
        seasonNumber: season.seasonNumber, ...(options?.episodeTags ? { episodeTags: options.episodeTags } : {}),
        ...(options?.messageId ? { replaceMessageId: options.messageId } : {}) },
        ...(options?.automatic ? { automatic: true } : {}) };
    } });
}

export async function enqueueMediaryUrgentReplaceRequests(repository: WorkflowRepository) {
  const discovery = buildReplacementDiscoveryGuard(repository);
  const checkAcquisition: ReplacementAcquisitionGuard = async work => {
    const result = await discovery(work);
    if (!result.allowed) return result;
    const missing = await acquireLlmPreflightError({ settings: getAccountScopedSettings(work.accountId, repository) });
    return missing ? { allowed: false, message: missing } : result;
  };
  // Wrap the discovery-guarded reservation so the ticket remains held until
  // the resulting local run ID is durably associated with it.
  const ticketGuard = async (work: UserMessageScope, runLocal: () => Promise<LocalReplaceResult>): Promise<LocalReplaceResult> => {
    const heldByPeer = { status: "unsupported", code: "held_by_peer", message: "另一台设备正在处理", workflowRunId: null } as const;
    if (await isSyncExecutionBlocked(work.accountId)) return heldByPeer;
    const result = await queueReplaceForWork(repository, work, { automatic: true, runLocal });
    if (isRemoteAcquisitionReceipt(result)) return heldByPeer;
    return result.status === "unsupported" ? { ...result, workflowRunId: null } : result;
  };
  return enqueueUrgentReplaceRequests({ repository, checkAcquisition, queueWork: ticketGuard });
}

type RepairTarget = { tmdbId: number; mediaType: MediaType; seasonNumber?: number };
async function queueRepairLocal(repo: WorkflowRepository, accountId: string, target: RepairTarget, requestId?: string) {
  const blocked = await checkQueueDiscovery(repo, accountId, await resolveQueueStorage(accountId, undefined, repo));
  if (blocked) return blocked;
  const missing = await acquireLlmPreflightError({ settings: getAccountScopedSettings(accountId, repo) });
  if (missing) return { status: "unsupported" as const, code: "llm_not_configured" as const, message: missing };
  return queueCopyRepair({ repository: repo, accountId, tmdbId: target.tmdbId, mediaType: target.mediaType,
    ...(target.seasonNumber !== undefined && { seasonNumber: target.seasonNumber }),
    ...(requestId && { workflowRunId: "repair_" + requestId }) });
}

export async function repairTrackedTitle(accountId: string, target: RepairTarget) {
  const repo = getWorkflowRepository();
  const state = (await repo.listTrackedSeasonStates(accountId)).find(s => s.title.tmdbId === target.tmdbId &&
    (s.title.type === "movie") === (target.mediaType === "movie") &&
    (target.seasonNumber === undefined || s.season.seasonNumber === target.seasonNumber));
  if (!state) return { status: "not_tracked" as const, workflowRunId: null };
  const signal = managedFor(repo)?.signal;
  return routeMediarySyncAcquisition({ accountId, repo,
    prepare: () => signal?.aborted ? null : ({ op: "repair", targetMode: "auto",
      target: { ...target, title: state.title.title, candidateId: state.title.id } }),
    runLocal: async () => {
      signal?.throwIfAborted();
      return queueRepairLocal(repo, accountId, target);
    },
  });
}

export async function executeMediarySyncAcquisition(repo: WorkflowRepository, accountId: string,
  ticket: AcquireTicketPayload,
  refreshReplica: () => Promise<void | { ok: boolean; message?: string }> = () => runMediarySyncNow(accountId)): Promise<LocalAcquisitionResult> {
  const isAutoTarget = ticket.op !== "replace" && ticket.targetMode === "auto";
  const drive = (await repo.listConnectedStorages(accountId)).find(d => portableDriveKey(d.provider, d.providerUid) === ticket.driveKey);
  const { op, target } = ticket;
  if (!isAutoTarget && !drive) return { status: "unsupported", message: "影院主机未连接该网盘。" };
  const scopedStorageId = isAutoTarget ? undefined : drive!.id;
  const track = (run: () => Promise<LocalAcquisitionResult>) => withTitleIntent(repo, accountId, target, ticket.note, run);
  switch (op) {
    case "repair":
      if (!isAutoTarget) return { status: "unsupported", message: "补齐请求的目标无效。" };
      return queueRepairLocal(repo, accountId, target, ticket.requestId);
    case "track_movie":
    case "track_season": return track(() => queueCandidateTrackingLocal(target.candidateId, scopedStorageId, accountId));
    case "track_series": return track(() => queueCandidateSeriesLocal(target.candidateId, scopedStorageId, accountId));
    case "track_remaining": return track(async () => {
      const { queueRemainingSeasonsLocal } = await import("./library-catalog");
      return queueRemainingSeasonsLocal(target.tmdbId, scopedStorageId, accountId, target.seasonNumbers);
    });
    case "replace": {
      if (!drive) return { status: "unsupported", message: "影院主机未连接该网盘。" };
      const states = (await repo.listTrackedSeasonStates({ accountId, connectedStorageId: drive.id })).filter(s =>
        s.title.tmdbId === target.tmdbId && (s.title.type === "movie") === (target.mediaType === "movie"));
      const requestedTags = normalizeEpisodeTags(target.episodeTags);
      const scopedEpisode = target.mediaType !== "movie" && target.seasonNumber !== undefined && !!target.episodeTags?.length;
      const state = scopedEpisode ? states.find(s => s.season.seasonNumber === target.seasonNumber) : states[0];
      if (!state) return { status: "unsupported", message: "这部作品尚未在该网盘上追踪。" };
      if ((target.episodeTags?.length && !requestedTags.length) ||
          (scopedEpisode && (target.episodeTags!.length !== requestedTags.length ||
            requestedTags.some(code => !state.episodes.some(e => e.episodeCode === code))))) {
        return { status: "unsupported", message: "这次请求的季集与当前片库不符，没有派单。" };
      }
      const work = { accountId, drive: drive.id, titleKey: state.title.id };
      const explicitId = target.replaceMessageId?.trim() || undefined;
      if (explicitId || ticket.note !== undefined || scopedEpisode) {
        const requestId = ticket.requestId?.trim();
        const deterministicId = explicitId ?? (requestId ? `msg_order_${requestId}` : undefined);
        let exact = deterministicId ? await repo.getUserMessage({ accountId, id: deterministicId }) : null;
        const isDeletedSyncedMsg = async (id: string) => {
          // The current projection uses a bare ID; also recognize a prefixed tombstone.
          for (const logicalKey of [msgLogicalKey(id), `msg:${id}`]) {
            const row = await repo.getSyncStateRecord?.({ accountId, coll: "msg", logicalKey });
            if (!row) continue;
            try { if (JSON.parse(row.envelopeJson)?.deleted === true) return true; }
            catch { /* A malformed state row is not a tombstone. */ }
          }
          return false;
        };
        const withdrawn = { status: "unsupported", message: "换源说明已撤回。" } as const;
        if (deterministicId && !exact && await isDeletedSyncedMsg(deterministicId)) return withdrawn;
        if (explicitId && !exact) {
          const refreshed = await refreshReplica();
          if (refreshed?.ok === false) {
            return { status: "unsupported", message: refreshed.message ?? "同步换源说明失败，请稍后重试。" };
          }
          exact = await repo.getUserMessage({ accountId, id: explicitId });
        }
        const settleExisting = async (row: NonNullable<typeof exact>): Promise<LocalAcquisitionResult | null> => {
          if (row.status === "withdrawn") return withdrawn;
          if (row.drive !== work.drive || row.titleKey !== work.titleKey) {
            return { status: "unsupported", message: "换源说明不属于该作品或网盘。" };
          }
          if (requestedTags.length && target.mediaType !== "movie" &&
              JSON.stringify(normalizeEpisodeTags(row.episodeTags).sort()) !== JSON.stringify([...requestedTags].sort())) {
            return { status: "unsupported", message: "留言指定的集数与这次请求不一致，未执行。" };
          }
          if (row.status === "done") return { status: "already_completed", workflowRunId: row.runId ?? null };
          if (row.status === "processing") {
            const localSnap = row.runId ? await repo.getWorkflowRunSnapshot(row.runId, accountId) : null;
            const status: string | undefined = localSnap?.workflowRun.status;
            if (status === "completed" || status === "succeeded") return { status: "already_completed", workflowRunId: row.runId };
            // A foreign claim is not completion and must not start another run.
            return { status: "already_running", workflowRunId: row.runId ?? null };
          }
          return null;
        };
        if (deterministicId && await isDeletedSyncedMsg(deterministicId)) return withdrawn;
        if (exact) {
          const existingOutcome = await settleExisting(exact);
          if (existingOutcome) return existingOutcome;
        }
        const now = new Date().toISOString();
        if (!exact) {
          const note = ticket.note?.trim().slice(0, 500);
          if (explicitId && !note) return { status: "unsupported", message: "换源说明尚未同步到位，请稍后重试。" };
          const body = note || `请为《${state.title.title}》更换更清晰的画质或更稳定的片源版本`;
          const requestedTagsJson = JSON.stringify(requestedTags);
          const messages = await repo.listUserMessages(work);
          if (!messages.some(message => message.status === "pending" && message.body === body &&
              JSON.stringify(normalizeEpisodeTags(message.episodeTags)) === requestedTagsJson)) {
            const created = await repo.createUserMessage({ ...work, body, episodeTags: requestedTags, now, ...(deterministicId ? { id: deterministicId } : {}) });
            const createdOutcome = await settleExisting(created);
            if (createdOutcome) return createdOutcome;
          }
        }
        await repo.markUserMessagesUrgent({ ...work, now });
      }
      return queueReplaceRequest({ repository: repo, work, origin: "user", checkAcquisition: replacementAdmission(repo) });
    }
    default: return { status: "unsupported", message: "不支持该获取操作。" };
  }
}

export function buildReplacementDiscoveryGuard(repo: WorkflowRepository, origin: "user" | "patrol" = "user"): ReplacementAcquisitionGuard<DiscoveryEligibilityFailureCode> {
  return async (work) => {
    const workspace = await resolveQueueStorage(work.accountId, work.drive || null, repo);
    const blocked = await checkQueueDiscovery(repo, work.accountId, workspace, work.drive, origin);
    return blocked ? { allowed: false, message: blocked.message, ...(blocked.code ? { code: blocked.code } : {}) } : { allowed: true };
  };
}

/** A viewer can manage an independent login, never the host's shared one. */
export async function freezePlaybackDrive(repo: WorkflowRepository, drive: ConnectedStorage) {
  const { accountId, id } = drive;
  const signal = managedFor(repo)?.signal;
  if (isDemoMode() || drive.status === "frozen" || !hasUsableStorageCredential(drive) || !await canRefreshCinemaDrive(accountId, id, repo)) return;
  const epoch = credentialEpoch(drive.payload);
  if (await tryRefreshDriveCredentialFromSyncBeforeFreeze(id, epoch, { repo, accountId }) || signal?.aborted) return;
  return freezeConnectedStorage(id, "网盘登录已失效", epoch, accountId, repo);
}

async function freezeConnectedStorage(storageId: string, reason: string, failedEpoch?: number, accountId?: string,
  repository = getWorkflowRepository()): Promise<boolean> {
  try {
    const signal = managedFor(repository)?.signal;
    const accounts = accountId ? [accountId] : [...new Set([DEFAULT_ACCOUNT_ID, ...(await repository.listAccounts()).map(a => a.id)])];
    for (const owner of accounts) {
      const drive = (await repository.listConnectedStorages(owner)).find(row => row.id === storageId);
      if (!drive) continue;
      const epoch = failedEpoch ?? credentialEpoch(drive.payload);
      // Background callers let the next run test a newly pulled credential.
      // The explicit connection test already pulled and probed its candidate.
      if (failedEpoch === undefined) await tryRefreshDriveCredentialFromSyncBeforeFreeze(storageId, epoch, { repo: repository, accountId: owner });
      return await withMediarySyncAccountLock(owner, async () => {
        const latest = (await repository.listConnectedStorages(owner)).find(row => row.id === storageId);
        if (!latest || latest.status === "frozen" || credentialEpoch(latest.payload) !== epoch || signal?.aborted) return false;
        await repository.setConnectedStorageStatus(storageId, "frozen", reason, new Date().toISOString());
        recordDiagnosticError("drive_auth", "storage_frozen");
        wakeProgressSync(repository, owner);
        console.warn("[media-track] 网盘认证失效，已暂停使用。");
        return true;
      });
    }
  } catch {
    console.error("[media-track] 无法暂停已失效的网盘。");
  }
  return false;
}

/**
 * Probe a connected drive's cookie with a cheap root listing. A dead cookie
 * (Pan115AuthError) freezes the drive; a healthy one (re-)activates it. This is
 * the explicit "测试连接" trigger and the deterministic freeze/unfreeze hook the
 * e2e drives — independent of waiting for the next acquisition/patrol.
 */
export async function testConnection(
  accountId: string,
  connectedStorageId: string,
): Promise<{ ok: boolean; status: "active" | "frozen"; message: string }> {
  const creds = await getAccountStorageCredentials(accountId, connectedStorageId, { strictId: true });
  if (!creds) {
    return { ok: false, status: "frozen", message: "找不到该网盘的凭证。" };
  }
  const brand = getStorageBrand(creds.provider);
  let failedEpoch = creds.epoch;
  let waitingForHost = false;
  const probe = async (candidate: AccountStorageCredentials, synced = false) => {
    const attempted: { expectedEpoch: number; syncedFromPeer?: boolean } = { expectedEpoch: candidate.epoch };
    try {
      await probeStorageConnection(candidate.provider, candidate.cookie, candidate.rootCid, candidate.credential,
        tokenHooks(accountId, candidate.id, candidate.provider, attempted));
    } finally {
      // A probe can rotate and test a fresh token itself. Compare the final
      // attempted epoch, not the initial one, when deciding whether to freeze.
      failedEpoch = attempted.expectedEpoch;
    }
    await getWorkflowRepository().setConnectedStorageStatus(candidate.id, "active", null, null);
    await resolveCachedDriveSpace(accountId, candidate.id, "active", { forceRefresh: true });
    const didSync = synced || Boolean(attempted.syncedFromPeer);
    return { ok: true, status: "active" as const, message: didSync ? "已通过 Mediary Sync 更新网盘凭证并验证连接正常。" : "连接正常。" };
  };
  try { return await probe(creds); }
  catch (error) {
    waitingForHost = requiresHostRefresh(error);
    if (!waitingForHost && !brand.isAuthError(error)) return { ok: false, status: creds.status, message: "连接检测失败，请检查网络后重试。" };
  }
  // A pulled credential is a candidate, not proof it can authenticate.
  if (await tryRefreshDriveCredentialFromSyncBeforeFreeze(creds.id, failedEpoch)) {
    const retryCreds = await getAccountStorageCredentials(accountId, connectedStorageId, { strictId: true });
    if (retryCreds) {
      try { return await probe(retryCreds, true); }
      catch (error) {
        waitingForHost = requiresHostRefresh(error);
        if (!waitingForHost && !brand.isAuthError(error)) return { ok: false, status: retryCreds.status, message: "连接检测失败，请检查网络后重试。" };
      }
    }
  }
  if (waitingForHost) return { ok: false, status: creds.status, message: `正在等待主机刷新${creds.provider === "pikpak" ? "PikPak" : "光鸭"}登录，请稍后重试。` };
  const frozen = await freezeConnectedStorage(creds.id, "网盘登录已失效", failedEpoch, accountId);
  if (!frozen) {
    const latest = (await getWorkflowRepository().listConnectedStorages(accountId)).find(row => row.id === creds.id);
    return { ok: false, status: latest?.status ?? "frozen", message: "未能确认网盘连接，请重试。" };
  }
  return { ok: false, status: "frozen", message: `网盘登录已失效，请重新绑定同一个${brand.label}。` };
}

/** A cheap brand-specific read used to probe whether a drive's cookie is alive.
 *  Throws the brand's auth error on a dead cookie (caller freezes). */
async function probeStorageConnection(
  provider: string,
  cookie: string,
  rootCid: string | null,
  credential: TokenCredential | null,
  // Persist a rotated credential if the probe refreshes it mid-flight. Wired by
  // testConnection (an existing drive). Omitted at first-connect (no row yet).
  hooks?: ReturnType<typeof tokenHooks>,
): Promise<void> {
  const onCredentialRefresh = hooks?.onCredentialRefresh;
  const { Pan115CookieClient, Pan123Client, QuarkCookieClient, TianyiClient } = await import(
    "@media-track/workflow"
  );
  if (provider === "pikpak") {
    await new PikPakClient({
      accessToken: String(credential?.accessToken ?? ""), refreshToken: String(credential?.refreshToken ?? ""),
      ...(hooks?.rotatePikPak && { rotate: hooks.rotatePikPak }),
    }).getProfileUid();
    return;
  }
  if (provider === "guangya") {
    const blob = (credential ?? {}) as { accessToken?: string; refreshToken?: string; deviceId?: string };
    // Token-auth: validateToken() does account/v1/user/me + refresh-retry on 401;
    // a dead token pair throws GuangYaAuthError (caller freezes). rootCid unused.
    await new GuangYaClient({
      accessToken: blob.accessToken ?? "",
      refreshToken: blob.refreshToken ?? "",
      // Pin the SAME persisted device id as connect/worker so "Test connection"
      // doesn't mint a fresh one (harmless today — validate is account-host — but
      // consistent with the rest of the brand's device-pinning).
      ...(blob.deviceId === undefined ? {} : { deviceId: blob.deviceId }),
      // A 401 during the probe refreshes the token pair; persist it so the DB
      // doesn't keep a stale token that later wrongly freezes the drive. (The
      // client option keeps 光鸭's own onTokensRefreshed vocabulary.)
      ...(hooks?.rotateGuangYa && { rotate: hooks.rotateGuangYa }),
    }).validateToken();
    return;
  }
  if (provider === "tianyi") {
    const blob = (credential ?? {}) as {
      sessionKey?: string;
      sessionSecret?: string;
      accessToken?: string;
      refreshToken?: string;
      familySessionKey?: string;
    };
    // Token-auth: a cheap personal-cloud root listing ("-11") verifies the
    // sessionKey. A stale session triggers the client's renewSession (accessToken
    // → refreshToken fallback) — persist the renewed blob so the DB doesn't keep
    // a dead session that later wrongly freezes the drive. Both renewal steps
    // failing throws TianyiAuthError (caller freezes). rootCid unused.
    await new TianyiClient({
      manualGet: guardedManualGet,
      sessionKey: blob.sessionKey ?? "",
      ...(blob.sessionSecret === undefined ? {} : { sessionSecret: blob.sessionSecret }),
      accessToken: blob.accessToken ?? "",
      refreshToken: blob.refreshToken ?? "",
      ...(blob.familySessionKey === undefined ? {} : { familySessionKey: blob.familySessionKey }),
      ...(onCredentialRefresh ? { onCredentialRefresh } : {}),
    }).listFiles("-11");
    return;
  }
  if (provider === "pan123") {
    const blob = (credential ?? {}) as { token?: string };
    // 纯 token(v1 无刷新——web 面无 refresh 端点):listFiles("0") 验根可读。
    // maxPages:1 守住 cheap-read 契约——验活只需第一页,不为存量大账号全量翻页。
    // 死 token → Pan123Client 抛 Pan123AuthError → registry isAuthError 冻结。
    // onCredentialRefresh 不接(client 无该 option),签名里的参数对 pan123 闲置。
    await new Pan123Client({ token: blob.token ?? "", manualGet: guardedManualGet }).listFiles("0", { maxPages: 1 });
    return;
  }
  if (provider === "quark" || provider === "uc") {
    // An auth probe needs only the first page; don't crawl a user's entire root.
    const client = new QuarkCookieClient({ cookie, ...(provider === "uc" ? { profile: UC_PROFILE } : {}) });
    await client.listItems({ directoryId: rootCid ?? "0", page: 1 });
    return;
  }
  if (provider === "pan115") {
    await new Pan115CookieClient({ cookie, listPageDelayMs: 0 }).getDirectoryInfo({
      directoryId: rootCid ?? "0",
    });
    return;
  }
  throw new Error(`unknown storage brand: ${provider}`);
}

/**
 * Whether the background worker has a drive it could use. Returns false when:
 * - adapter is "115", no env cookie, and no connected 网盘 on any account
 *   (genuine fresh deploy), OR
 * - the repository probe throws (transient DB blip) — fail quiet so the tick
 *   does not crash; callers must not treat false as a definitive "no drives".
 * Multi-user: any account's drive counts (EXISTS, not per-account scan).
 * Cheap + non-throwing.
 */
export async function workerHasConfiguredDrive(): Promise<boolean> {
  const managed = managedFor(repository);
  if (managed?.attached && !await managed.maySchedule()) return false;
  if ((process.env.MEDIA_TRACK_STORAGE_ADAPTER ?? "fake") !== "115") {
    return true; // fake/dev executor never needs a cookie
  }
  if (!managed?.attached && (process.env.PAN115_COOKIE ?? "").trim().length > 0) {
    return true; // legacy env-cookie bootstrap path
  }
  try {
    return await getWorkflowRepository().hasAnyConnectedStorage();
  } catch {
    // Cheap + non-throwing: DB blip must not crash the background worker tick.
    return false;
  }
}

const NO_CONNECTED_DRIVE_MESSAGE =
  "尚未连接可用网盘，请先在「设置 → 网盘与片源」中绑定网盘后再试。";

function createUnconfiguredStorageExecutor(): StorageExecutor {
  const fail = async (): Promise<never> => {
    throw new Error(NO_CONNECTED_DRIVE_MESSAGE);
  };
  return {
    getSpace: async () => null,
    createDirectory: fail,
    listVideoFiles: fail,
    listUnparsedVideoFiles: fail,
    renameFile: fail,
    transfer: fail,
    flattenDirectory: fail,
    deleteFiles: fail,
    removeDirectory: fail,
    listTree: fail,
    listSubdirectories: fail,
    listChildDirectories: fail,
    moveFiles: fail,
  };
}

async function getWorkerStorageExecutor(
  accountId: string = DEFAULT_ACCOUNT_ID,
  connectedStorageId?: string | null,
  options?: { strictId?: boolean },
): Promise<StorageExecutor> {
  const repo = getWorkflowRepository();
  const signal = managedFor(repo)?.signal;
  const storage = await buildWorkerStorageExecutor(accountId, connectedStorageId, options);
  if (signal?.aborted) throw new Error(CINEMA_MANAGED_MESSAGE);
  return guardedStorage(storage, repo);
}

async function buildWorkerStorageExecutor(
  accountId: string = DEFAULT_ACCOUNT_ID,
  connectedStorageId?: string | null,
  options?: { strictId?: boolean },
): Promise<StorageExecutor> {
  const adapter = process.env.MEDIA_TRACK_STORAGE_ADAPTER ?? "fake";
  // "115" is the legacy name for "real storage mode"; the actual brand now comes
  // from the resolved drive's provider, so a quark drive works under the same gate.
  if (adapter === "115") {
    if (options?.strictId && !connectedStorageId) {
      throw new Error("该任务未绑定有效网盘，已拒绝回落到默认网盘");
    }
    const creds = await getAccountStorageCredentials(accountId, connectedStorageId, options);
    if (options?.strictId && !creds) {
      throw new Error("该任务所属网盘已解绑或不可用，无法执行跨盘操作");
    }
    if (creds) {
      // Scope writes to THIS drive's own provisioned dirs — not the global env CIDs
      // (which belong to the default account's drive). Dispatch by the drive's
      // brand: 115 → Storage115Executor, quark → QuarkStorageExecutor.
      const scopeCids = [creds.rootCid, creds.moviesCid, creds.tvCid, creds.animeCid].filter(
        (cid): cid is string => Boolean(cid),
      );
      // Token-auth brands (光鸭/天翼) authenticate with a rotating credential blob
      // (not a cookie): pass the credential + a persist hook so a mid-run refresh
      // writes the new blob back into this drive's payload. Cookie brands (115/
      // 夸克) keep the cookie path untouched.
      if (isRegisteredStorageProvider(creds.provider) && getStorageBrand(creds.provider).authKind === "token") {
        return createExecutorForBrand({
          provider: creds.provider,
          credential: creds.credential ?? {},
          scopeCids,
          env: process.env,
          ...tokenHooks(accountId, creds.id, creds.provider, { expectedEpoch: creds.epoch }),
        });
      }
      return createExecutorForBrand({
        provider: creds.provider,
        cookie: creds.cookie,
        scopeCids,
        env: process.env,
      });
    }
    // Legacy env-cookie 115 bootstrap when PAN115_COOKIE AND explicit 115 write
    // scope CIDs are configured in env; otherwise return a lazy brand-agnostic
    // placeholder so outer callers (runScheduledType3, runNextQueuedWorkflow) don't
    // crash on "PAN115_COOKIE is required" or "MEDIA_TRACK_115_WRITE_SCOPE_REQUIRED"
    // when a DB-hydrated pan115.cookie mirror exists without env write-scope CIDs.
    if (!managedFor(repository)?.attached && !connectedStorageId && hasUsableLegacyEnv115(accountId, await getWorkflowRepository().listConnectedStorages(accountId), process.env)) {
      return createProtectedPan115CookieStorageExecutorFromEnv({ env: process.env });
    }
    return createUnconfiguredStorageExecutor();
  }
  if (adapter !== "fake") {
    throw new Error(`MEDIA_TRACK_STORAGE_ADAPTER_UNSUPPORTED: ${adapter}`);
  }
  fakeStorageExecutor ??= new FakeStorageExecutor({
    transferOutcomes: fakeTransferOutcomes(),
  });
  return fakeStorageExecutor;
}

/**
 * The 115 landing parent CIDs for a run's account. Sourced from the account's
 * connected_storage (set at connect-time directory provision); falls back to the
 * env CIDs when the account has no 115 connection or the adapter is fake.
 */
async function getWorkerStorageParents(
  accountId: string = DEFAULT_ACCOUNT_ID,
  connectedStorageId?: string | null,
  options?: { strictId?: boolean },
): Promise<{
  tv: string;
  anime: string;
  movies: string;
}> {
  if (process.env.MEDIA_TRACK_STORAGE_ADAPTER === "115" && options?.strictId && !connectedStorageId) {
    throw new Error("该任务未绑定有效网盘，无法安全解析目标目录");
  }
  const creds =
    process.env.MEDIA_TRACK_STORAGE_ADAPTER === "115"
      ? await getAccountStorageCredentials(accountId, connectedStorageId, options)
      : null;
  if (process.env.MEDIA_TRACK_STORAGE_ADAPTER === "115" && options?.strictId) {
    if (!creds) {
      throw new Error("该任务所属网盘已解绑或不可用，无法解析目标目录");
    }
    if (!creds.moviesCid) {
      throw new Error("该任务所属网盘尚未完成电影目录初始化，无法安全入库，请先在设置页重新检测网盘目录");
    }
    return {
      tv: creds.tvCid ?? "",
      anime: creds.animeCid ?? creds.tvCid ?? "",
      movies: creds.moviesCid,
    };
  }
  return {
    tv: creds?.tvCid || storageParentDirectoryId(),
    anime: creds?.animeCid || creds?.tvCid || animeParentDirectoryId(),
    movies: creds?.moviesCid || moviesParentDirectoryId(),
  };
}

/**
 * The V2 acquisition agent is a bare LanguageModel driving the sandbox tool-loop
 * (not the old AgentNodes). The adapter policy forces vercel-ai whenever the live
 * connector adapter or 115 storage is in use; the fake adapter gets a no-op stub so
 * dev/demo runs complete without a real model. The preferred subtitle language is
 * passed to each workflow as standing context, not baked into the model instance.
 */
/** Resolve the live agent model config the SAME way the worker builds it: DB
 *  (pass an account-scoped repo) → .env (AGENT_MODEL_* with XIAOMI_MIMO_* as a
 *  back-compat fallback) → 出厂免费预设 FREE_LLM_PRESET（Kilo 免费池，issue #52
 *  之后的兜底层）。回落只看 baseURL 与 modelId：两者都空（未设或空串，含
 *  .env.example 照抄形态）即视为无自定义配置、回落免费预设，所以 baseURL/modelId
 *  永远有可用值 —— 未配置的自部署实例开箱即用。apiKey 不参与回落判定，理由：
 *  ①key 没有独立意义，url/model 双空=没配自己的服务（设置页「清空地址保存」后
 *  DB 只剩 blank-keep 的 key，正是这个形态，不能再让它阻断回落）；②回落分支返回
 *  FREE_LLM_PRESET 且不携带 apiKey —— 残留 key 属于用户自配服务（如 DeepSeek），
 *  绝不能作为 Authorization 头发给 Kilo 免费池第三方（免费池本就无 key 调用）；
 *  ③Kilo 只接收绑定到该 origin 的已存 key，或同源非免费 env 配置的 key。
 *  旧模型 ID 迁移只作用于返回值，不动库。
 *  注意 env 层的 createAgentModelFromEnv 维持「三键全空」判定不动 —— env 是运维
 *  显式配置，语义不同。半截配置（baseURL/modelId 只有一边非空）照旧原样返回，
 *  由下游 llmConfigError fail-fast（用户错误不静默变免费池）。Shared by
 *  getAgentModel and testLlmConnectionAction so the Settings 「测试连接」exercises
 *  exactly what acquisitions use.
 *
 *  `source` 标记生效值来自哪一层（DB 层参与了任何一项就算 db）：设置页（Task 4）
 *  用它判定免费档（"free-preset"）与「来自环境变量」的呈现，不用再跑一次 predicate。 */
export async function resolveAgentModelConfig(
  repository: ScopedSettingsReader,
  roleOrEnv: ModelRole | NodeJS.ProcessEnv = "default",
  env: NodeJS.ProcessEnv = process.env,
  includeFallback = true,
): Promise<Readonly<ResolvedAgentModel>> {
  const role = typeof roleOrEnv === "string" ? roleOrEnv : "default";
  if (typeof roleOrEnv !== "string") env = roleOrEnv;
  const cinema = await repository.getCinemaModel?.();
  const shared = cinema?.shared;
  const inherited = shared?.mode === "synced_primary" ? {
    baseURL: shared.baseUrl, modelId: shared.model,
    ...(shared.apiKey ? { apiKey: shared.apiKey } : {}),
    ...(shared.headers ? { customHeaders: shared.headers } : {}),
    source: "synced" as const, ssrfPolicy: Object.freeze({ requireHttps: true, blockPrivateAndLoopback: true }),
  } : null;
  if (cinema && !cinema.host) return Object.freeze(inherited ?? { ...FREE_LLM_PRESET, source: "free-preset" as const });
  const route = await repository.getModelRoute?.(role, includeFallback);
  if (route) return route;
  const llm = await readLegacyLlmConfig(repository);
  // env 内部的 modern→legacy 兜底 blank-aware（Copilot r2 B）：出厂 .env.example
  // 带三个空串 AGENT_MODEL_* 键，与有值的 XIAOMI_MIMO_* 并存时空串不能遮蔽
  // legacy 值 —— 否则下面的免费预设回落会把用户的 legacy 服务静默换成 Kilo。
  // 与 agent-model.ts 的 createAgentModelFromEnv 同一条规则（isBlankEnvValue
  // 自 @media-track/workflow 导入，单一谓词，无跨包复制体）。DB→env 的 ??
  // 不动：DB 值 undefined 才看 env 是既有语义（DB 空串已在 getLlmConfig 归一为
  // undefined）。
  const pickEnvValue = (modern: string | undefined, legacy: string | undefined): string | undefined => {
    const picked = isBlankEnvValue(modern) ? legacy : modern;
    return isBlankEnvValue(picked) ? undefined : picked;
  };
  const envBaseURL = pickEnvValue(env.AGENT_MODEL_BASE_URL, env.XIAOMI_MIMO_BASE_URL);
  const envApiKey = resolveAgentModelEnvApiKey(env);
  const envModelId = pickEnvValue(env.AGENT_MODEL_ID, env.XIAOMI_MIMO_MODEL_ID)?.trim();

  // Ownership-tier isolation: an account-owned `llm_base_url` NEVER borrows the operator's
  // env key (`AGENT_MODEL_API_KEY` / `XIAOMI_MIMO_API_KEY`); even a global/unscoped DB
  // `llm_base_url` only borrows an env key at the same normalized service path as `envBaseURL`.
  const ownBaseURL = repository.getOwnSetting
    ? (await repository.getOwnSetting(LLM_BASE_URL_SETTING_KEY))?.trim() || undefined
    : undefined;
  const canBorrowEnvKey =
    !ownBaseURL &&
    (!llm.baseURL || Boolean(envBaseURL && sameLlmEndpoint(llm.baseURL, envBaseURL)));

  const baseURL = llm.baseURL ?? envBaseURL;
  if ("invalidModel" in llm) return Object.freeze({ source: "db" as const, ...(baseURL ? { baseURL } : {}) });
  const rawModelId = llm.modelId ?? envModelId;
  const sourceKey = isBlankEnvValue(env.AGENT_MODEL_ID) ? env.XIAOMI_MIMO_API_KEY : env.AGENT_MODEL_API_KEY;
  if (!llm.modelId && envModelId && (echoesCredential(envModelId, sourceKey?.trim() ?? "") ||
      echoesCredential(envModelId, envApiKey?.trim() ?? ""))) {
    return Object.freeze({ source: "env" as const, ...(baseURL ? { baseURL } : {}) });
  }
  const modelId = rawModelId === undefined ? undefined : normalizeKiloModelId(baseURL ?? "", rawModelId);
  const useKiloEnvKey = !sameLlmOrigin(baseURL, FREE_LLM_PRESET.baseURL) ||
    (sameLlmOrigin(baseURL, envBaseURL) && !isFreeLlmPreset({
      baseURL: baseURL ?? "",
      modelId: modelId ?? "",
    }));
  const apiKey = llm.apiKey ?? (canBorrowEnvKey && useKiloEnvKey ? envApiKey : undefined);
  // 出厂回落：只看 baseURL 与 modelId（都比 env 层的「三键全空」宽一档，理由见上）。
  if (isBlankEnvValue(baseURL) && isBlankEnvValue(modelId)) {
    // 不带 apiKey：FREE_LLM_PRESET 本就只有 baseURL/modelId，残留 key 就地丢弃（②）。
    return Object.freeze(inherited ?? { ...FREE_LLM_PRESET, source: "free-preset" as const });
  }
  const source =
    llm.apiKey !== undefined || llm.baseURL !== undefined || llm.modelId !== undefined ? "db" : "env";
  // The effective model and key may come from different ownership tiers.
  // Reject an echo after normalization without changing the selected source.
  if (modelId && apiKey && echoesCredential(modelId, apiKey)) {
    return Object.freeze({ source, ...(baseURL ? { baseURL } : {}) });
  }
  return Object.freeze({
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(baseURL === undefined ? {} : { baseURL: isKiloPresetGateway(baseURL) ? FREE_LLM_PRESET.baseURL : baseURL }),
    ...(modelId === undefined ? {} : { modelId }),
    source,
  });
}

/** GET and successful edits return one consistent model-center projection.
 * Never send an inherited endpoint or its credential to the browser. */
export async function withInheritedModel(view: ModelCenterView, settings: ReturnType<typeof getAccountScopedSettings>): Promise<ModelCenterView> {
  if (view.inheritedUnavailable) return view;
  // With a saved default the account fields are its display aliases.
  // Otherwise the account may still own an unmigrated legacy connection.
  const { getModelRoute: _route, ...scoped } = settings;
  const inherited = await readModelStatus(resolveAgentModelConfig(view.routing.defaultRef ? {
    getSetting: settings.getGlobalSetting, ...(settings.getCinemaModel ? { getCinemaModel: settings.getCinemaModel } : {}),
  } : scoped));
  if (!inherited || inherited.source === "synced") {
    return { ...view, inheritedUnavailable: true };
  }
  const preset = detectLlmProviderPreset(inherited.baseURL ?? "");
  const free = preset.noApiKey && isFreeLlmPreset(inherited);
  // Scope belongs to the effective Cue route even if its ID is unsafe to display.
  if (inherited.baseURL && !free && view.cueEndpointScope !== "unavailable" && !activeModelRef(view.routing, "cue")) {
    const scope = await cueEndpointScope(inherited.baseURL);
    if (scope !== "public") view = { ...view, cueEndpointScope: scope };
  }
  if (!inherited.modelId || llmConfigError(inherited) ||
      sensitiveModelId(inherited.modelId, inherited.baseURL, inherited.apiKey, inherited.customHeaders)) {
    return { ...view, inheritedUnavailable: true };
  }
  return { ...view, inherited: {
    modelId: inherited.modelId, source: inherited.source, presetId: preset.noApiKey && !free ? "custom" : preset.id,
  } };
}

/** Acquire-time LLM pre-check (issue #52)，随出厂免费预设收窄：对**生效配置**
 *  （resolveAgentModelConfig：DB → env → FREE_LLM_PRESET 回落）跑 llmConfigError。
 *  零配置 → 回落补齐 baseURL/modelId → 校验通过 → 返 null 不拦（开箱即用语义
 *  保留，#52 原先拦的「完全没配」场景已不存在）；半截配置（DB 或 env 的
 *  baseURL/modelId 一空一非空——saveLlmConfigAction 允许存这种行）→ 回落不
 *  触发（回落只认两键全空）→ 返回可行动文案，点击获取时友好拦截。不拦的话
 *  run 会入队，单用户（默认账号）路径的 getAgentModel 在 claim 之前抛
 *  llmConfigError，异常传出 drain（background-worker 只 console.error）→ run
 *  永久 queued、无失败卡、无通知 —— ghost run。fake/demo adapter 不需要 LLM
 *  → 恒 null（永不拦 demo/fake）。签名与 actions.ts 的调用点保持不变。 */
export async function acquireLlmPreflightError(
  arg:
    | string
    | {
        settings: { getSetting(key: string): Promise<string | null> };
        env?: NodeJS.ProcessEnv;
      },
): Promise<string | null> {
  const settings = typeof arg === "string" ? getAccountScopedSettings(arg) : arg.settings;
  const env = typeof arg === "string" ? process.env : arg.env ?? process.env;
  if (env.MEDIA_TRACK_AGENT_ADAPTER !== "vercel-ai") {
    return null;
  }
  const resolved = await resolveAgentModelConfig(settings, "acquire", env, false);
  return llmConfigError(resolved);
}

async function getAgentModel(repository: ScopedSettingsReader): Promise<{
  model: ReturnType<typeof createAgentModelFromEnv>;
  titleResearch: ReturnType<typeof titleResearchOptions>;
  /** The config that built `model` (baseURL/modelId only — NEVER the apiKey: the
   *  worker only needs it to run isFreeLlmPreset for the free-tier failure copy).
   *  The stub (fake adapter) path carries the resolved values all the same. */
  llmConfig: { baseURL?: string; modelId?: string };
  preferredLanguage: string | undefined;
  qualityPreference: "high" | "medium" | undefined;
  selectionPreference: string | undefined;
}> {
  assertWorkflowAgentAdapterPolicy(process.env);
  const env = process.env;
  const adapter = env.MEDIA_TRACK_AGENT_ADAPTER === "vercel-ai" ? "vercel-ai" : "fake";
  const preferredLanguage = await getPreferredLanguage(repository);
  const qualityPreference = await getQualityPreference(repository);
  let selectionPreference = await getSelectionPreference(repository);
  if (selectionPreference === undefined) {
    const rawToolsBrain = repository.getOwnSetting
      ? await repository.getOwnSetting(MUSE_BRAIN_TOOLS_SETTING_KEY)
      : await repository.getSetting(MUSE_BRAIN_TOOLS_SETTING_KEY);
    selectionPreference = deriveSelectionHintFromToolsBrain(rawToolsBrain, qualityPreference);
  }

  // Resolve the live model config the SAME way the test action does (shared
  // resolver) — DB-first, then .env, then the shipped free preset
  // (baseURL+modelId 双空回落，key 不参与判定).
  const resolved = await resolveAgentModelConfig(repository, "acquire", env);
  const { baseURL, modelId } = resolved;
  // Fail-fast pre-check (issue #49): on the live (vercel-ai) path, if baseURL or
  // modelId is missing the run would die on its first model call. With the free
  // preset fallback this only trips on HALF-configured setups (e.g. a baseURL
  // without a modelId) — a user error that must not silently become the free
  // pool. Throw the actionable, agnostic guidance NOW — before building/using
  // the model — so the user gets guidance at 获取 time instead of a raw failure
  // after a long agent run. apiKey may be empty (keyless local LLM is valid);
  // the fake/stub adapter never needs a model config.
  if (adapter === "vercel-ai") {
    const configError = llmConfigError(resolved);
    if (configError) {
      throw new Error(configError);
    }
  }
  const isOwner = resolved.source !== "synced";
  // A task's first output and fallback budget cannot be cached across runs.
  const model = adapter === "vercel-ai" ? createAgentModel({
    ...resolved, ssrfPolicy: { blockPrivateAndLoopback: !isOwner, requireHttps: !isOwner },
  }) : createStubAcquisitionModel();
  // Deliberately WITHOUT apiKey (see return type): the worker's llmConfig is a
  // display/copy hint (isFreeLlmPreset), not a credential carrier.
  const llmConfig = {
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(modelId === undefined ? {} : { modelId }),
  };
  return { model, llmConfig, preferredLanguage, qualityPreference, selectionPreference, titleResearch: titleResearchOptions(resolved) };
}

function fakeTransferOutcomes() {
  const outcomes: Record<string, { status: "succeeded"; providerMessage: string; files: VerifiedFile[] }> = {};
  for (let snapshotNumber = 1; snapshotNumber <= 20; snapshotNumber += 1) {
    const candidateId = `snapshot_${snapshotNumber}_candidate_1`;
    outcomes[candidateId] = {
      status: "succeeded",
      providerMessage: "fake transfer completed",
      files: episodeCodes(1, 24).map((code) => fakeVerifiedFile(candidateId, code)),
    };
  }
  return outcomes;
}

function fakeVerifiedFile(candidateId: string, code: string): VerifiedFile {
  return {
    id: `${candidateId}_${code}`,
    storageDirectoryId: "assigned_by_fake_storage",
    name: `Demo.${code}.mkv`,
    sizeBytes: 1_000_000_000,
    episodeCode: code,
    providerFileId: `provider_${candidateId}_${code}`,
  };
}

function episodeCodes(seasonNumber: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => episodeCode(seasonNumber, index + 1));
}

function storageDirectoryIdForCandidate(_candidateId: string): string {
  // Empty means "let the Type 2 workflow create the canonical
  // `Title (Year)/Season N` directory under the configured parent".
  return process.env.MEDIA_TRACK_DEFAULT_TV_STORAGE_DIRECTORY_ID ?? "";
}

function storageParentDirectoryId(): string {
  return (
    process.env.MEDIA_TRACK_TV_PARENT_CID ??
    process.env.MEDIA_TRACK_115_TEST_ROOT_CID ??
    "fake_library_root"
  );
}

/**
 * Separate 115 landing parent for anime. Falls back to the TV parent when
 * MEDIA_TRACK_ANIME_PARENT_CID is unset, so anime simply co-locates with TV
 * until a dedicated Anime directory is configured.
 */
function animeParentDirectoryId(): string {
  return process.env.MEDIA_TRACK_ANIME_PARENT_CID ?? storageParentDirectoryId();
}

function defaultQuality(): string {
  return "4K";
}

export interface ForeignWorkFinding {
  stagingDirectoryId: string;
  files: Array<{ providerFileId: string; sourcePath: string }>;
}

export interface ForeignWorkReview {
  workflowRunId: string;
  titleName: string;
  connectedStorageId: string | null;
  findings: ForeignWorkFinding[];
}

/** Foreign-work findings recorded by a run, for the user-confirmation page. */
export async function getForeignWorkReview(workflowRunId: string): Promise<ForeignWorkReview | null> {
  const repository = getWorkflowRepository();
  const snapshot = await repository.getWorkflowRunSnapshot(workflowRunId, await getCurrentAccountId());
  if (!snapshot) {
    return null;
  }
  const findings = snapshot.workflowRun.auditEvents
    .filter((event) => event.type === "foreign_work_detected")
    .map((event) => event.data as unknown as ForeignWorkFinding)
    .filter((finding) => Array.isArray(finding?.files) && finding.files.length > 0);
  return {
    workflowRunId,
    titleName: snapshot.title.title,
    connectedStorageId: snapshot.connectedStorageId ?? null,
    findings,
  };
}

export async function importForeignWorkFiles(input: {
  workflowRunId: string;
  providerFileIds: string[];
  movieTitle: string;
  year: number;
}): Promise<{ movieDirectoryId: string; movedFileIds: string[] }> {
  // Count as in flight: this creates a folder and moves files on the drive. A container
  // swap mid-way would leave the folder made and the files half moved, and the retry
  // then fails. /api/update/busy waits for this to settle before the updater swaps.
  return whileInFlight(async () => {
    // Recheck the hold now that this import is counted in flight. The action checks it too,
    // but between that check and this increment the updater could take the hold and see
    // inFlightCount() === 0 (busy:false), then swap mid-move. Ordering the increment before
    // this check closes that gap: if the hold is on here, the swap has not been cleared yet.
    if (isUpdateHoldActive(Date.now())) throw new UpdateInProgressError();
    const runId = input.workflowRunId.trim();
    if (!runId) {
      throw new Error("缺少有效的工作流标识，无法验证待入库文件来源");
    }
    // Foreign-work UI is free-text title/year only (no TMDB id). Folder stays the
    // legacy `Title (Year)` form on purpose — `importForeignWorkAsMovie` supports
    // `{tmdb-N}` only when a caller passes tmdbId.
    const accountId = await getCurrentAccountId();
    const repository = getWorkflowRepository();
    const snapshot = await repository.getWorkflowRunSnapshot(runId, accountId);
    if (!snapshot) {
      throw new Error("未找到对应的工作流记录或无访问权限");
    }
    const allowedIds = new Set<string>();
    for (const ev of snapshot.workflowRun.auditEvents) {
      if (ev.type !== "foreign_work_detected") continue;
      const finding = ev.data as unknown as ForeignWorkFinding;
      if (!Array.isArray(finding?.files)) continue;
      for (const f of finding.files) {
        if (typeof f?.providerFileId === "string") allowedIds.add(f.providerFileId);
      }
    }
    if (input.providerFileIds.some((id) => !allowedIds.has(id))) {
      throw new Error("提交的文件不属于该任务记录的待确认隔离区");
    }

    // Strictly derive target drive from server-trusted run metadata (NEVER client-supplied storageId).
    // In live storage mode, fail closed for ANY run without a recorded `connectedStorageId` instead
    // of guessing ownership from the current default drive or env CIDs.
    const targetStorageId = snapshot.connectedStorageId;
    const isLiveStorage = (process.env.MEDIA_TRACK_STORAGE_ADAPTER ?? "fake") === "115";
    if (!targetStorageId && isLiveStorage) {
      throw new Error("该历史任务未记录所属网盘，实时网盘模式下为防跨盘误操作已拒绝入库");
    }

    const strictOpts = isLiveStorage ? { strictId: true } : undefined;
    const parents = await getWorkerStorageParents(accountId, targetStorageId, strictOpts);
    return importForeignWorkAsMovie({
      storage: await getWorkerStorageExecutor(accountId, targetStorageId, strictOpts),
      providerFileIds: input.providerFileIds,
      movieTitle: input.movieTitle,
      year: input.year,
      moviesParentDirectoryId: parents.movies,
    });
  });
}

function moviesParentDirectoryId(): string {
  return (
    process.env.MEDIA_TRACK_MOVIES_PARENT_CID ??
    process.env.MEDIA_TRACK_115_TEST_ROOT_CID ??
    "fake_movies_root"
  );
}

// ---------------------------------------------------------------------------
// 115 connection (QR login) — cookie lives in the DB once connected; the
// repo-root .env PAN115_COOKIE remains the bootstrap fallback.

const PAN115_COOKIE_KEY = "pan115.cookie";
const PAN115_META_KEY = "pan115.cookieMeta";

let pan115CookieHydrated = false;

/** DB cookie (newer truth from QR connect) wins over the .env bootstrap. */
export async function hydratePan115CookieFromDb(): Promise<void> {
  if (managedFor(repository)?.attached) return;
  if (pan115CookieHydrated) {
    return;
  }
  pan115CookieHydrated = true;
  try {
    const cookie = await getWorkflowRepository().getSetting(PAN115_COOKIE_KEY);
    if (cookie) {
      process.env.PAN115_COOKIE = cookie;
    }
  } catch (error) {
    console.error(`[media-track] failed to hydrate 115 cookie from DB: ${String(error)}`);
  }
}

/**
 * After unbinding a pan115 drive: drop the legacy global cookie mirror when it
 * belongs to that drive (UID match) OR the cookie UID is unparseable (defensive
 * clear — cannot prove it is a different drive). No-op when the mirror clearly
 * belongs to another 115 uid.
 */
export async function clearPan115GlobalMirrorForUnboundDrive(
  providerUid: string,
  repository: Pick<WorkflowRepository, "getSetting" | "deleteSetting"> = getWorkflowRepository(),
): Promise<void> {
  const cookie = (await repository.getSetting(PAN115_COOKIE_KEY))?.trim() ?? "";
  if (cookie) {
    const cookieUid = parsePan115Uid(cookie);
    if (cookieUid === null || cookieUid === providerUid) {
      await repository.deleteSetting(PAN115_COOKIE_KEY);
      await repository.deleteSetting(PAN115_META_KEY);
    }
  }
  const envCookie = (process.env.PAN115_COOKIE ?? "").trim();
  if (envCookie) {
    const envUid = parsePan115Uid(envCookie);
    if (envUid === null || envUid === providerUid) {
      delete process.env.PAN115_COOKIE;
    }
  }
  pan115CookieHydrated = false;
}

export interface Pan115ConnectionStatus {
  connected: boolean;
  source: "qr" | "env" | "none";
  userName: string | null;
  app: string | null;
  connectedAt: string | null;
}

export async function getPan115ConnectionStatus(): Promise<Pan115ConnectionStatus> {
  const repository = getWorkflowRepository();
  const cookie = await repository.getSetting(PAN115_COOKIE_KEY);
  if (cookie) {
    const metaRaw = await repository.getSetting(PAN115_META_KEY);
    let meta: { userName?: string; app?: string; connectedAt?: string } = {};
    try {
      meta = metaRaw ? (JSON.parse(metaRaw) as typeof meta) : {};
    } catch {
      meta = {};
    }
    return {
      connected: true,
      source: "qr",
      userName: meta.userName ?? null,
      app: meta.app ?? null,
      connectedAt: meta.connectedAt ?? null,
    };
  }
  if (process.env.PAN115_COOKIE) {
    return { connected: true, source: "env", userName: null, app: null, connectedAt: null };
  }
  return { connected: false, source: "none", userName: null, app: null, connectedAt: null };
}

export interface ConnectedStorageView {
  id: string;
  provider: string;
  providerUid: string;
  label: string | null;
  connectedAt: string | null;
  /** Bind time — orders drives (earliest = primary workspace). */
  createdAt: string;
  /** active = usable; frozen = cookie died (re-bind to recover). */
  status: "active" | "frozen";
  /** True once category directories are provisioned (CIDs stored). */
  provisioned: boolean;
  /** Cached or freshly probed drive space (totalBytes / usedBytes). Null when never probed. */
  space?: DriveSpaceInfo | null;
}

/**
 * §7 P2: the CURRENT account's connected network drives, sanitized for the
 * settings UI — the cookie/payload is NEVER exposed, only display metadata.
 */
export async function getAccountConnectedStorages(options?: {
  includeSpace?: boolean;
}): Promise<ConnectedStorageView[]> {
  const accountId = await getCurrentAccountId();
  const repository = getWorkflowRepository();
  const rawRows = await repository.listConnectedStorages(accountId);
  const order = await getAccountDriveOrder(accountId, repository);
  const rows = sortDrivesByOrder(rawRows, order);
  const includeSpace = options?.includeSpace === true;
  return Promise.all(
    rows.map(async (row) => {
      const meta = (row.payload as { meta?: { connectedAt?: string } } | null)?.meta;
      const space = includeSpace ? await resolveCachedDriveSpace(accountId, row.id, row.status) : undefined;
      return {
        id: row.id,
        provider: row.provider,
        providerUid: row.providerUid,
        label: row.label,
        connectedAt: meta?.connectedAt ?? null,
        createdAt: row.createdAt,
        status: row.status,
        provisioned: Boolean(row.tvCid && row.moviesCid && row.animeCid),
        ...(space === undefined ? {} : { space }),
      };
    }),
  );
}

const inFlightSpaceProbes = new Map<string, Promise<DriveSpaceInfo | null>>();

/**
 * Resolve a drive's space with a 30-minute DB cache (`drive_space_cache`).
 * When the cache is fresh, returns it without network I/O; when expired or
 * missing on an active drive, probes via a lightweight read-only executor and
 * updates the cache; on probe failure, falls back to the stale cached entry.
 */
export async function resolveCachedDriveSpace(
  accountId: string,
  storageId: string,
  status: "active" | "frozen" = "active",
  options?: { forceRefresh?: boolean },
): Promise<DriveSpaceInfo | null> {
  const inflightKey = `${accountId}:${storageId}:${options?.forceRefresh ? "force" : "normal"}`;
  const existing = inFlightSpaceProbes.get(inflightKey);
  if (existing) {
    return existing;
  }
  const run = (async (): Promise<DriveSpaceInfo | null> => {
    const repository = getWorkflowRepository();
    let cached: DriveSpaceCacheEntry | null = null;
    try {
      cached = (await repository.getDriveSpaceCache?.(storageId)) ?? null;
    } catch {
      console.warn("[drive-space] cache read failed");
    }

    const nowMs = Date.now();
    const probedMs = cached ? Date.parse(cached.probedAt) : Number.NaN;
    const isFresh =
      !options?.forceRefresh &&
      cached !== null &&
      Number.isFinite(probedMs) &&
      nowMs - probedMs < DRIVE_SPACE_CACHE_TTL_MS;

    if (isFresh && cached) {
      return { totalBytes: cached.totalBytes, usedBytes: cached.usedBytes };
    }

    if (status === "frozen" || process.env.MEDIA_TRACK_STORAGE_ADAPTER !== "115" ||
        (!options?.forceRefresh && await isMediarySyncFollower(accountId))) {
      return cached ? { totalBytes: cached.totalBytes, usedBytes: cached.usedBytes } : null;
    }

    try {
      const storages = await repository.listConnectedStorages(accountId);
      const drive = storages.find(
        (s) => s.id === storageId && isRegisteredStorageProvider(s.provider),
      );
      if (!drive) {
        return cached ? { totalBytes: cached.totalBytes, usedBytes: cached.usedBytes } : null;
      }
      const { cookie, credential } = extractStorageCredential(drive.provider, drive.payload);
      if (!cookie && !credential) {
        return cached ? { totalBytes: cached.totalBytes, usedBytes: cached.usedBytes } : null;
      }
      const scopeCids = [drive.rootCid, drive.moviesCid, drive.tvCid, drive.animeCid].filter(
        (cid): cid is string => Boolean(cid),
      );
      const executor =
        getStorageBrand(drive.provider).authKind === "token"
          ? createExecutorForBrand({
              provider: drive.provider,
              credential: credential ?? {},
              scopeCids,
              env: process.env,
              ...tokenHooks(accountId, drive.id, drive.provider, { expectedEpoch: credentialEpoch(drive.payload) }),
            })
          : createExecutorForBrand({
              provider: drive.provider,
              cookie,
              scopeCids,
              env: process.env,
            });
      if (!executor.getSpace) {
        return cached ? { totalBytes: cached.totalBytes, usedBytes: cached.usedBytes } : null;
      }
      const fresh = await executor.getSpace().catch(async (error: unknown) => {
        if (drive.provider === "pikpak" && getStorageBrand("pikpak").isAuthError(error)) {
          // Respect the same Sync ownership and epoch checks as a playback failure.
          await freezePlaybackDrive(repository, drive);
        }
        throw error;
      });
      if (fresh && Number.isFinite(fresh.totalBytes) && Number.isFinite(fresh.usedBytes) && (fresh.totalBytes > 0 || fresh.totalBytes === -1)) {
        await repository.upsertDriveSpaceCache?.({
          storageId,
          totalBytes: fresh.totalBytes,
          usedBytes: fresh.usedBytes,
          probedAt: new Date(nowMs).toISOString(),
        });
        return fresh;
      }
    } catch {
      console.warn("[drive-space] probe failed, falling back to cached value");
    }

    return cached ? { totalBytes: cached.totalBytes, usedBytes: cached.usedBytes } : null;
  })().finally(() => {
    inFlightSpaceProbes.delete(inflightKey);
  });

  inFlightSpaceProbes.set(inflightKey, run);
  return run;
}

/** Thrown when a QR connect targets a 115 already bound to a DIFFERENT account
 *  (instance-wide UNIQUE(provider, provider_uid)). The route surfaces the message. */
export class StorageOwnedByOtherAccountError extends Error {
  constructor() {
    super("该网盘账号已被本实例的其他用户连接，无法重复绑定。");
    this.name = "StorageOwnedByOtherAccountError";
  }
}

/** A same-account re-login is the re-bind a 掉线 card asks for (「重新绑定即恢复」): store the
 *  fresh credential and bring the drive back. The upsert deliberately keeps the status,
 *  so the unfreeze is explicit here; until it runs, patrol and acquisition skip the drive. */
// Only a completed brand login reaches this path. Background token rotation
// stays on the ordinary update API and can never create an independent login.
async function storeDriveLogin(repo: WorkflowRepository, row: Parameters<WorkflowRepository["upsertConnectedStorage"]>[0]) {
  const service = managedFor(repo);
  if (service?.attached) return service.registerLogin(row);
  return repo.upsertConnectedStorage(row);
}

// An explicit relogin is never an insert. Viewers must supply the exact
// locally authorized drive even if they have another login of that brand.
async function checkDriveLoginTarget(repo: WorkflowRepository, accountId: string,
  existing: { id: string; providerUid: string } | null | undefined, expected: string | undefined) {
  if (expected !== undefined && (!existing || expected !== settingsDriveId(existing.id, existing.providerUid))) {
    throw new DriveLoginMismatch();
  }
  const allowed = expected === undefined
    ? await canManageCinema(accountId, repo)
    : await canRefreshCinemaDrive(accountId, existing!.id, repo);
  if (!allowed) throw new Error(CINEMA_MANAGED_MESSAGE);
}

async function refreshConnectedStorage(
  repository: ReturnType<typeof getWorkflowRepository>,
  existing: { id: string; status: "active" | "frozen" },
  row: Parameters<ReturnType<typeof getWorkflowRepository>["upsertConnectedStorage"]>[0],
): Promise<void> {
  await withMediarySyncAccountLock(row.accountId, async () => {
    const latest = await repository.findConnectedStorageByUid(row.provider, row.providerUid);
    if (latest && latest.accountId !== row.accountId) throw new StorageOwnedByOtherAccountError();
    if (!latest || latest.id !== existing.id) throw new DriveLoginMismatch();
    if (!await canRefreshCinemaDrive(row.accountId, latest.id, repository)) throw new Error(CINEMA_MANAGED_MESSAGE);
    const payload = objectValue(row.payload);
    await storeDriveLogin(repository, { ...row, id: latest.id,
      rootCid: latest.rootCid, moviesCid: latest.moviesCid, tvCid: latest.tvCid, animeCid: latest.animeCid,
      payload: { ...payload, meta: { ...objectValue(payload.meta), credentialEpoch: credentialEpoch(latest?.payload, 0) + 1 } },
    });
    if (latest.status === "frozen") {
      await repository.setConnectedStorageStatus(latest.id, "active", null, null);
    }
  });
}

/**
 * Shared bind skeleton for the two TOKEN brands (光鸭/天翼): enforce instance-wide
 * ownership, then refresh-or-insert the connected_storage row. The parts that
 * genuinely differ per brand — uid derivation (光鸭 validates its token over the
 * network for the authoritative sub; 天翼 parses session.loginName) and the
 * credential-blob / meta shape — are the thin caller's job; it computes
 * providerUid, builds credentialBlob + meta, and hands them here.
 * - reject: this (provider, uid) already belongs to ANOTHER account → throw.
 * - refresh: same account re-login → overwrite payload with {…credentialBlob, meta},
 *   keeping the row's id / CIDs / label / createdAt (the client's freshly-rotated
 *   credential replaces the old one; anything durable that must survive renewal
 *   already lives under `meta`, e.g. 天翼's loginName).
 * - insert: new connection → best-effort provision the media tree under the brand's
 *   provisionRootId, store id `cs_<provider>_<uidSuffix>` with label null.
 * ⚠️ 光鸭's deviceId-pinning-on-rebind is threaded IN by the caller (it peeks the
 *   existing row and bakes the pinned deviceId into credentialBlob) so this helper
 *   stays brand-agnostic. Cookie brands (夸克/115) are NOT collapsed here — they
 *   carry real per-brand differences (115 ownership + app_settings mirror; 夸克
 *   cookie shape) and keep their own binds.
 */
async function bindTokenConnectedStorage(input: {
  expected?: string | undefined;
  provider: string;
  providerUid: string;
  credentialBlob: Record<string, unknown>;
  meta: Record<string, unknown>;
  /** Pre-fetched row (光鸭 already looks it up to pin deviceId) — pass it to avoid
   *  a duplicate findConnectedStorageByUid on every bind. Omit to let the helper
   *  fetch; `null` means "looked up, none found" (don't re-fetch). */
  existing?: Awaited<ReturnType<ReturnType<typeof getWorkflowRepository>["findConnectedStorageByUid"]>>;
}): Promise<{ providerUid: string }> {
  const { provider, providerUid, credentialBlob, meta } = input;
  const accountId = await requireAuthenticatedAccountId();
  const repository = getWorkflowRepository();
  const existing =
    input.existing !== undefined
      ? input.existing
      : await repository.findConnectedStorageByUid(provider, providerUid);
  const decision = resolveStorageBinding({ provider, providerUid, accountId, existing });
  if (decision.action === "reject") {
    throw new StorageOwnedByOtherAccountError();
  }
  await checkDriveLoginTarget(repository, accountId, existing, input.expected);
  const payload = { ...credentialBlob, meta: { ...meta, credentialEpoch: credentialEpoch(existing?.payload, 0) + 1 } };
  if (decision.action === "refresh" && existing) {
    // Same account re-login → refresh the credential blob, keep the resolved CIDs.
    await refreshConnectedStorage(repository, existing, {
      id: existing.id,
      accountId,
      provider,
      providerUid,
      label: existing.label,
      payload,
      rootCid: existing.rootCid,
      moviesCid: existing.moviesCid,
      tvCid: existing.tvCid,
      animeCid: existing.animeCid,
      createdAt: existing.createdAt,
    });
    return { providerUid };
  }
  // insert: provision the media tree under the brand's provisionRootId. Best-effort
  // — a failure still stores the connection (worker self-heals / falls back later).
  let cids: { rootCid: string | null; moviesCid: string | null; tvCid: string | null; animeCid: string | null } = {
    rootCid: null,
    moviesCid: null,
    tvCid: null,
    animeCid: null,
  };
  let latestBlob: Record<string, unknown> = payload;
  try {
    cids = await provisionDriveCategoryDirs(provider, "", credentialBlob, async refreshed => {
      const blob = objectValue(refreshed);
      if (extractStorageCredential(provider, blob).credential) latestBlob = refreshedTokenPayload(provider, blob, latestBlob);
    });
  } catch {
    console.error(`[media-track] ${provider} directory provision failed (will store without CIDs)`);
  }
  const idSuffix = providerUid.replace(/[^A-Za-z0-9]/g, "").slice(0, 48);
  await storeDriveLogin(repository, {
    id: await driveStorageIdForBinding(repository, accountId, provider, providerUid, `cs_${provider}_${idSuffix}`),
    accountId,
    provider,
    providerUid,
    label: null,
    payload: latestBlob,
    rootCid: cids.rootCid,
    moviesCid: cids.moviesCid,
    tvCid: cids.tvCid,
    animeCid: cids.animeCid,
    createdAt: new Date().toISOString(),
  });
  return { providerUid };
}

/**
 * §7 P2: bind a freshly-exchanged 115 cookie to the CURRENT account's
 * connected_storage, enforcing instance-wide ownership and provisioning the
 * category directories on a genuinely new connection.
 * - reject: the 115 (by provider_uid) already belongs to another account.
 * - refresh: same account re-scanned → update the cookie payload, keep CIDs.
 * - insert: new connection → provision Movies/TV/Anime (or honor env CIDs) + store.
 */
async function bindPan115ConnectedStorage(input: {
  expected?: string | undefined;
  accountId: string;
  cookie: string;
  userName: string;
  app: string;
}): Promise<void> {
  const repository = getWorkflowRepository();
  const providerUid = parsePan115Uid(input.cookie) ?? "pan115_default";
  const existing = await repository.findConnectedStorageByUid("pan115", providerUid);
  const decision = resolveStorageBinding({
    provider: "pan115",
    providerUid,
    accountId: input.accountId,
    existing,
  });
  if (decision.action === "reject") {
    throw new StorageOwnedByOtherAccountError();
  }
  await checkDriveLoginTarget(repository, input.accountId, existing, input.expected);
  const payload = {
    cookie: input.cookie,
    meta: { userName: input.userName, app: input.app, connectedAt: new Date().toISOString(), credentialEpoch: credentialEpoch(existing?.payload, 0) + 1 },
  };
  if (decision.action === "refresh" && existing) {
    // Keep the already-resolved directory CIDs; only refresh the cookie.
    await refreshConnectedStorage(repository, existing, {
      id: existing.id,
      accountId: input.accountId,
      provider: "pan115",
      providerUid,
      label: input.userName,
      payload,
      rootCid: existing.rootCid,
      moviesCid: existing.moviesCid,
      tvCid: existing.tvCid,
      animeCid: existing.animeCid,
      createdAt: existing.createdAt,
    });
    return;
  }
  // insert: honor env CIDs if a deploy pre-configured them, else provision a fresh
  // media-track/ tree under the 115 root. Provisioning is best-effort — a failure
  // still stores the connection (worker falls back to env CIDs).
  let cids = {
    rootCid: process.env.MEDIA_TRACK_115_TEST_ROOT_CID ?? null,
    moviesCid: process.env.MEDIA_TRACK_MOVIES_PARENT_CID ?? null,
    tvCid: process.env.MEDIA_TRACK_TV_PARENT_CID ?? null,
    animeCid: process.env.MEDIA_TRACK_ANIME_PARENT_CID ?? null,
  };
  const hasEnvCids = Boolean(cids.tvCid && cids.moviesCid && cids.animeCid);
  if (!hasEnvCids && process.env.MEDIA_TRACK_STORAGE_ADAPTER === "115") {
    try {
      // Bootstrap (unrestricted) executor — a fresh drive has no write scope yet,
      // and the protected/env executor throws without one (the catch-22 that left
      // 115 drives stuck "目录待建"). Steady-state acquisition uses a scoped executor.
      const executor = createBootstrapPan115CookieStorageExecutor({ cookie: input.cookie });
      const provisioned = await provisionCategoryDirs({
        baseParentId: "0", // 115 account root
        ...customDirNamesFromEnv(process.env),
        storage: {
          // listChildDirectories = single-level, root-safe (find-or-create reads
          // the account root's children; recursive listSubdirectories is guarded).
          listChildDirs: (parentId: string) => executor.listChildDirectories(parentId),
          createDirectory: (dir) => guardedStorage(executor, repository).createDirectory(dir),
        },
      });
      cids = {
        rootCid: provisioned.rootCid,
        moviesCid: provisioned.moviesCid,
        tvCid: provisioned.tvCid,
        animeCid: provisioned.animeCid,
      };
    } catch {
      console.error("[media-track] 115 directory provision failed (will use env fallback)");
    }
  }
  await storeDriveLogin(repository, {
    id: await driveStorageIdForBinding(repository, input.accountId, "pan115", providerUid, `cs_${providerUid}`),
    accountId: input.accountId,
    provider: "pan115",
    providerUid,
    label: input.userName,
    payload,
    rootCid: cids.rootCid,
    moviesCid: cids.moviesCid,
    tvCid: cids.tvCid,
    animeCid: cids.animeCid,
    createdAt: new Date().toISOString(),
  });
}

export async function completePan115QrLogin(input: {
  expected?: string | undefined;
  session: { uid: string; time: number; sign: string; qrcodeContent: string };
  app?: string;
}): Promise<{ userName: string; app: string }> {
  const accountId = await requireAuthenticatedAccountId();
  const { Pan115QrLoginClient, PAN115_QR_LOGIN_APPS } = await import("@media-track/workflow");
  const app = (PAN115_QR_LOGIN_APPS as readonly string[]).includes(input.app ?? "")
    ? (input.app as (typeof PAN115_QR_LOGIN_APPS)[number])
    : "alipaymini";
  const client = new Pan115QrLoginClient();
  const result = await client.exchangeCookie(input.session, app);
  // Bind to the current account's connected_storage first — this throws on an
  // ownership conflict BEFORE we touch any global state.
  await bindPan115ConnectedStorage({
    accountId, expected: input.expected,
    cookie: result.cookie,
    userName: result.userName,
    app: result.app,
  });
  const repository = getWorkflowRepository();
  // Back-compat: single-user (default account) still mirrors the cookie into the
  // global setting + env so the legacy env path keeps working. Multi-user accounts
  // do NOT pollute the shared global cookie.
  if (accountId === DEFAULT_ACCOUNT_ID && !managedFor(repository)?.attached && await canManageCinema(accountId, repository)) {
    await repository.setSetting(PAN115_COOKIE_KEY, result.cookie);
    await repository.setSetting(
      PAN115_META_KEY,
      JSON.stringify({
        userName: result.userName,
        app: result.app,
        connectedAt: new Date().toISOString(),
      }),
    );
    process.env.PAN115_COOKIE = result.cookie;
    pan115CookieHydrated = true;
  }
  return { userName: result.userName, app: result.app };
}

/**
 * Tree model: bind a pasted 夸克 cookie to the current account as a new drive
 * (brand "quark"). 夸克 QR-login is not cleanly automatable and the browser
 * automation skill forbids auto-reading cookies, so v1 takes the cookie the user
 * copies from their Network request header (Copy as cURL). Enforces instance-wide
 * ownership (same uid can't belong to two accounts) and provisions the
 * media-track/{Movies,TV,Anime} tree on a genuinely new connection (best-effort).
 */
export async function connectQuarkCookie(rawCookie: string, expected?: string): Promise<{ providerUid: string }> {
  return connectCloudFamilyCookie(rawCookie, "quark", expected);
}

/** Settings "添加网盘 → UC网盘". Same family protocol as 夸克 — one implementation,
 *  driven by the brand registry (label + provisioning root), so a future family
 *  member needs no new connect path. */
export async function connectUcCookie(rawCookie: string, expected?: string): Promise<{ providerUid: string }> {
  return connectCloudFamilyCookie(rawCookie, "uc", expected);
}

/** Bind a pasted cookie for a 阿里云盘族 brand (夸克 / UC). Enforces instance-wide
 *  ownership, live-probes BEFORE binding, and provisions the media tree on a
 *  genuinely new connection. */
async function connectCloudFamilyCookie(
  rawCookie: string,
  provider: "quark" | "uc",
  expected?: string,
): Promise<{ providerUid: string }> {
  const accountId = await requireAuthenticatedAccountId();
  const label = getStorageBrand(provider).label;
  const cookie = rawCookie.trim();
  if (!cookie) {
    throw new Error(`请粘贴${label} cookie。`);
  }
  // Identical cookie key names across the family (verified live on UC).
  const providerUid = parseCloudDriveUid(cookie);
  if (!providerUid) {
    throw new Error(
      `无法从该 cookie 解析${label}账号（需包含 __uid 或 __kps）；请从浏览器 Network 请求头复制完整 Cookie（Copy as cURL 最省事）。`,
    );
  }
  const repository = getWorkflowRepository();
  const existing = await repository.findConnectedStorageByUid(provider, providerUid);
  const decision = resolveStorageBinding({ provider, providerUid, accountId, existing });
  if (decision.action === "reject") {
    throw new StorageOwnedByOtherAccountError();
  }
  await checkDriveLoginTarget(repository, accountId, existing, expected);
  // Live-check BEFORE bind (parity with 123/天翼/光鸭): dead/revoked cookie must
  // not land in connected_storages. Always probe the account root ("0"), not
  // existing.rootCid (that is the mediary category tree — user may have deleted
  // it; a missing layout dir must not block cookie refresh).
  try {
    await probeStorageConnection(provider, cookie, "0", null);
  } catch (error) {
    throw new Error(
      `无法用该 cookie 连接${label}：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const payload = { cookie, meta: { connectedAt: new Date().toISOString(), credentialEpoch: credentialEpoch(existing?.payload, 0) + 1 } };
  if (decision.action === "refresh" && existing) {
    // Same account re-bind → refresh the cookie, keep the resolved CIDs.
    await refreshConnectedStorage(repository, existing, {
      id: existing.id,
      accountId,
      provider,
      providerUid,
      label: existing.label,
      payload,
      rootCid: existing.rootCid,
      moviesCid: existing.moviesCid,
      tvCid: existing.tvCid,
      animeCid: existing.animeCid,
      createdAt: existing.createdAt,
    });
    return { providerUid };
  }
  // insert: provision the category tree under the 夸克 root ("0"). Best-effort —
  // a failure still stores the connection (worker falls back to env CIDs / none).
  // Auth already proved live above; provision errors are non-fatal layout issues.
  let cids: { rootCid: string | null; moviesCid: string | null; tvCid: string | null; animeCid: string | null } = {
    rootCid: null,
    moviesCid: null,
    tvCid: null,
    animeCid: null,
  };
  try {
    const executor = createExecutorForBrand({ provider, cookie, scopeCids: [] });
    cids = await provisionCategoryDirs({
      baseParentId: getStorageBrand(provider).provisionRootId, // family account root ("0")
      ...customDirNamesFromEnv(process.env),
      storage: {
        listChildDirs: (parentId: string) => executor.listChildDirectories(parentId),
        createDirectory: (dir) => guardedStorage(executor, repository).createDirectory(dir),
      },
    });
  } catch {
    console.error(`[media-track] ${label} directory provision failed (will store without CIDs)`);
  }
  const idSuffix = providerUid.replace(/[^A-Za-z0-9]/g, "").slice(0, 48);
  await storeDriveLogin(repository, {
    id: await driveStorageIdForBinding(repository, accountId, provider, providerUid, `cs_${provider}_${idSuffix}`),
    accountId,
    provider,
    providerUid,
    label: null,
    payload,
    rootCid: cids.rootCid,
    moviesCid: cids.moviesCid,
    tvCid: cids.tvCid,
    animeCid: cids.animeCid,
    createdAt: new Date().toISOString(),
  });
  return { providerUid };
}

/**
 * 夸克扫码登录:用 CAS service_ticket 兑换 drive cookie,再走与 cookie 粘贴**完全
 * 相同**的绑定/provision(connectQuarkCookie 即那条核心,接收 cookie 串)。最终凭证
 * 有效性由用户真机扫码确认;兑换失败时设置页折叠的 cookie 粘贴是回退。
 */
export async function completeQuarkQrLogin(serviceTicket: string, expected?: string): Promise<{ providerUid: string }> {
  return completeCloudFamilyQrLogin(serviceTicket, "quark", expected);
}

/** Settings "添加网盘 → UC网盘": finish a UC QR scan. Same family CAS flow as 夸克 —
 *  only the QR profile differs, so the whole exchange+bind path is shared. */
export async function completeUcQrLogin(serviceTicket: string, expected?: string): Promise<{ providerUid: string }> {
  return completeCloudFamilyQrLogin(serviceTicket, "uc", expected);
}

/** Redeem a CAS service_ticket into a drive cookie and bind it, for a 阿里云盘族
 *  brand. ⚠️ The ticket→cookie hop is the fragile one on both brands; a failure
 *  here surfaces to the UI, which offers cookie paste as the fallback. */
async function completeCloudFamilyQrLogin(
  serviceTicket: string,
  provider: "quark" | "uc",
  expected?: string,
): Promise<{ providerUid: string }> {
  await requireAuthenticatedAccountId();
  const { QuarkQrLoginClient, QUARK_QR_PROFILE, UC_QR_PROFILE } = await import("@media-track/workflow");
  const profile = provider === "uc" ? UC_QR_PROFILE : QUARK_QR_PROFILE;
  const { cookie } = await new QuarkQrLoginClient({ profile }).exchangeCookie(serviceTicket);
  return connectCloudFamilyCookie(cookie, provider, expected);
}

/**
 * 光鸭云盘:粘贴 access_token + refresh_token 绑定为一块新盘。与 connectQuarkCookie
 * 同构,只是凭证是 token 二元组(非 cookie)且认证走 validateToken()(account/v1/user/me)
 * 而非 listItems。validateToken() 返回 sub 作为 providerUid(键 UNIQUE(provider,uid));
 * token 失效会抛 GuangYaAuthError → 报错返回。绑定/provision/refresh 全镜像夸克路径。
 */
export async function connectGuangYa(rawAccessToken: string, rawRefreshToken: string, expected?: string): Promise<{ providerUid: string }> {
  await requireAuthenticatedAccountId();
  const accessToken = rawAccessToken.trim();
  const refreshToken = rawRefreshToken.trim();
  if (!accessToken || !refreshToken) {
    throw new Error("请填写光鸭 access_token 与 refresh_token。");
  }
  // Pin a stable device id ONCE at connect time. Persisting it (vs. letting the
  // client auto-generate a fresh one each worker run) keeps the `Did` header
  // constant across runs, so 光鸭's risk control sees one device, not many.
  const deviceId = generateGuangYaDeviceId();
  // validateToken() confirms the pair is live AND yields the authoritative sub.
  let currentAccessToken = accessToken;
  let currentRefreshToken = refreshToken;
  const client = new GuangYaClient({ accessToken, refreshToken, deviceId, onTokensRefreshed: (tokens) => {
    currentAccessToken = tokens.accessToken;
    currentRefreshToken = tokens.refreshToken;
  } });
  let providerUid: string;
  try {
    providerUid = await client.validateToken();
  } catch (error) {
    throw new Error(
      `无法用该 token 登录光鸭云盘（请确认 access_token / refresh_token 完整且未过期）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // 风控: a re-bind must NOT look like a new device — reuse the already-pinned
  // deviceId when this uid is already connected, else keep the freshly-generated
  // one. Baking the resolved deviceId into credentialBlob here lets
  // bindTokenConnectedStorage stay brand-agnostic (it never touches deviceId).
  const existing = await getWorkflowRepository().findConnectedStorageByUid("guangya", providerUid);
  const pinnedDeviceId = (existing?.payload as { deviceId?: string } | null)?.deviceId ?? deviceId;
  return bindTokenConnectedStorage({
    expected,
    provider: "guangya",
    providerUid,
    credentialBlob: { accessToken: currentAccessToken, refreshToken: currentRefreshToken, deviceId: pinnedDeviceId },
    meta: { connectedAt: new Date().toISOString() },
    existing, // reuse the row we just fetched for deviceId-pinning (no double lookup)
  });
}

/** Bind only the authenticated subject. No ID token or login session enters storage. */
export async function connectPikPak(tokens: PikPakTokens, expected?: string): Promise<{ providerUid: string }> {
  await requireAuthenticatedAccountId();
  let current = { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
  const providerUid = await new PikPakClient({
    ...current, onTokensRefreshed: pair => { current = pair; },
  }).getProfileUid();
  return bindTokenConnectedStorage({
    expected, provider: "pikpak", providerUid, credentialBlob: current, meta: { connectedAt: new Date().toISOString() },
  });
}

/**
 * 天翼云盘:把一次登录换到的 TianyiSession(个人+家庭凭证一次拿到)绑定为当前账号
 * 的一块新盘(brand "tianyi")。QR 扫码与 SSON 粘贴两入口都收敛到这里,镜像
 * connectGuangYa 的结构(跨账号 reject / 同账号 refresh 保留 CIDs / 首绑 provision)。
 * - providerUid = session.loginName(键 UNIQUE(provider, provider_uid))。空 loginName
 *   = 换 session 没拿到账号标识,直接报错(否则空串当 uid 绑定,后续无法区分账号)。
 * ⚠️ 持久身份 loginName 落在 payload.meta.loginName(不放顶层):会话续期时
 *   tokenHooks 用 client 回传的凭证 blob + 保留的 meta 覆盖 payload,顶层
 *   loginName 会被冲掉,只有 meta 里的才持久(见 T6 契约注释 tokenHooks)。
 *   顶层放会轮换的凭证(sessionKey/accessToken/refreshToken/familySessionKey)和可选的 SSON。
 */
async function bindTianyiConnectedStorage(session: TianyiSession, sson?: string, expected?: string): Promise<{ providerUid: string }> {
  const providerUid = parseTianyiUid(session.loginName);
  if (!providerUid) {
    throw new Error("无法确定天翼云盘账号(登录返回的 loginName 为空);请重新扫码或粘贴 SSON 后重试。");
  }
  // The rotating credential blob (what the client/provision consume + what session
  // renewal replaces). loginName is durable identity → it lives ONLY under
  // payload.meta, never top-level (T6 contract: tokenHooks overwrites the
  // top-level blob on every renewal). familySessionKey rides along only when present.
  const credentialBlob: Record<string, unknown> = {
    sessionKey: session.sessionKey,
    ...(session.sessionSecret ? { sessionSecret: session.sessionSecret } : {}),
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    ...(sson ? { sson } : {}),
    ...(session.familySessionKey ? { familySessionKey: session.familySessionKey } : {}),
  };
  return bindTokenConnectedStorage({
    expected,
    provider: "tianyi",
    providerUid,
    credentialBlob,
    meta: { connectedAt: new Date().toISOString(), loginName: session.loginName },
  });
}

/**
 * 天翼扫码登录:用轮询确认后拿到的 redirectUrl,在 getSessionForPC.action 兑换全套
 * session(个人+家庭凭证一次拿到),再走与 SSON 粘贴完全相同的绑定/provision。导出
 * 供 QR 确认 API 路由(Task 8)调用。
 * ℹ️ QR 会话的 cookie jar 只在 exchangeSession 内部用完即弃 —— exchange 先于 bind,
 *    bind 只吃换好的 TianyiSession,jar 不参与绑定。
 */
export async function completeTianyiQrLogin(
  session: TianyiQrSession,
  redirectUrl: string,
  expected?: string,
): Promise<{ providerUid: string }> {
  await requireAuthenticatedAccountId();
  const { TianyiQrLoginClient } = await import("@media-track/workflow");
  // Wrap ONLY the exchange: a raw transport error (TIANYI_QR_HTTP_FAILED / timeout)
  // becomes an actionable branded message. bind() stays OUTSIDE the try so its
  // StorageOwnedByOtherAccountError propagates uncaught (the T8 route 409s on it).
  let tianyiSession: TianyiSession;
  try {
    tianyiSession = await new TianyiQrLoginClient().exchangeSession(session, redirectUrl);
  } catch (error) {
    throw new Error(`无法完成天翼扫码登录（请重新扫码）：${error instanceof Error ? error.message : String(error)}`);
  }
  return bindTianyiConnectedStorage(tianyiSession, undefined, expected);
}

/**
 * 天翼 SSON 兜底:粘贴 SSON cookie(扫码不便时的回退),loginBySson 走
 * unifyLoginForPC 重定向换全套 session,再绑定。SSON 为空直接报错(不触网)。
 */
export async function connectTianyiSson(sson: string, expected?: string): Promise<{ providerUid: string }> {
  await requireAuthenticatedAccountId();
  const trimmed = sson.trim();
  if (!trimmed) {
    throw new Error("请粘贴天翼 SSON cookie。");
  }
  const { TianyiQrLoginClient } = await import("@media-track/workflow");
  // Wrap ONLY the SSON login so a raw transport/timeout error surfaces as an
  // actionable branded message. bind() stays OUTSIDE the try so its
  // StorageOwnedByOtherAccountError propagates uncaught (T8 route 409s on it).
  let session: TianyiSession;
  try {
    session = await new TianyiQrLoginClient().loginBySson(trimmed);
  } catch (error) {
    throw new Error(
      `无法用该 SSON 登录天翼云盘（请确认 cookie 完整且未过期）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return bindTianyiConnectedStorage(session, trimmed, expected);
}

/**
 * 123网盘:把扫码/粘贴拿到的 90 天 token 绑定为当前账号的一块新盘(brand "pan123")。
 * QR 与粘 token 两入口都收敛到这里(镜像 bindTianyiConnectedStorage)。
 * - providerUid = parsePan123Uid(token)(解 JWT payload 的稳定数字用户 id)。解不出
 *   = token 不是合法 123 JWT,直接报错。
 * - 纯 token 模型:v1 无凭证轮换(makeTokenPersister 对 pan123 永不触发),credential
 *   blob 只有 {token};durable 元数据照约定放 payload.meta。
 */
async function bindPan123ConnectedStorage(rawToken: string, expected?: string): Promise<{ providerUid: string }> {
  const token = rawToken.trim();
  const providerUid = parsePan123UidOrThrow(token);
  return bindTokenConnectedStorage({
    expected,
    provider: "pan123",
    providerUid,
    credentialBlob: { token },
    meta: { connectedAt: new Date().toISOString() },
  });
}

/** 本地(纯函数零网络)从 123 登录 token 解稳定数字用户 id;解不出 = 不是合法 123
 *  JWT,抛精准错误。connect 两入口在触网 probe 前先走这里——垃圾输入不发给 123
 *  (否则 401 → 误导性的「确认 token 完整且未过期」措辞盖掉真原因)。 */
function parsePan123UidOrThrow(token: string): string {
  const providerUid = parsePan123Uid(token);
  if (!providerUid) {
    throw new Error("无法从该 token 识别 123网盘账号（不是有效的 123 登录 token）；请重新扫码或粘贴完整 token。");
  }
  return providerUid;
}

/**
 * 123 扫码登录完成:前端轮询 result 拿到 90 天 token 后,confirm 路由把 token 传来,
 * 这里直接绑定(123 无天翼那种 exchange 步骤——token 即最终凭证)。先本地解 uid 拦
 * 垃圾 token,再 probe 一次验活,防扫码流程异常拿到坏 token 入库。导出供 QR confirm
 * API 路由(T8)调用。
 */
export async function completePan123QrLogin(token: string, expected?: string): Promise<{ providerUid: string }> {
  await requireAuthenticatedAccountId();
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error("扫码登录未返回 token，请重新扫码。");
  }
  // 先本地解 uid(零网络,垃圾 token 得到精准错误),再验活、再绑(bind 留在 try 外,
  // StorageOwnedByOtherAccountError 原样上抛给路由 409)。
  parsePan123UidOrThrow(trimmed);
  try {
    await probeStorageConnection("pan123", "", null, { token: trimmed });
  } catch (error) {
    throw new Error(
      `无法用该扫码 token 连接 123网盘（请重新扫码）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return bindPan123ConnectedStorage(trimmed, expected);
}

/**
 * 123 粘 token 兜底:用户从浏览器 localStorage/抓包粘贴 90 天 token(扫码不便时的回退)。
 * 空/解不出 uid 直接报错(不触网);probe 验活后绑定。
 */
export async function connectPan123Token(rawToken: string, expected?: string): Promise<{ providerUid: string }> {
  await requireAuthenticatedAccountId();
  const trimmed = rawToken.trim();
  if (!trimmed) {
    throw new Error("请粘贴 123网盘登录 token。");
  }
  parsePan123UidOrThrow(trimmed);
  try {
    await probeStorageConnection("pan123", "", null, { token: trimmed });
  } catch (error) {
    throw new Error(
      `无法用该 token 连接 123网盘（请确认 token 完整且未过期）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return bindPan123ConnectedStorage(trimmed, expected);
}
