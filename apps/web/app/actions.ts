"use server";

import { assertHostSettingsAccess } from "../lib/tailnet-settings";

import { DESKTOP_AUTOPLAY_KEY, resolveIsDesktop } from "../lib/playback-mode";
import { revalidatePath } from "next/cache";
import { queueCandidateSeries, queueCandidateTracking, reserveCandidate } from "../lib/workflow-runtime";
import { assertNotDemo } from "../lib/demo-mode";
import { addOrUpdateConnector, saveJsonSource, type JsonSourceInstall, removeConnector, reprobeConnector, setConnectorEnabled } from "../lib/connector-registry";
import type { ManualPatrolResponse } from "../lib/manual-patrol";
import type { CandidateTrackingRequestResult, DiscoveryEligibilityFailureCode } from "../lib/workflow-runtime";
import { canManageCinema, canRefreshCinemaDrive, CINEMA_MANAGED_MESSAGE } from "../lib/sync/access";
import { describeAcquisitionReceipt, isRemoteAcquisitionReceipt, QUARANTINED_ACQUISITION_MESSAGE, type AcquisitionUnavailableCode } from "../lib/sync/acquisition-router";

const cinemaManagedFailure = { success: false, message: CINEMA_MANAGED_MESSAGE } as const;

// Display-only metadata for Sync. The host resolves the actual work from the candidate ID.
function orderLabel(title: unknown) {
  return typeof title === "string" && title.trim() ? { title: title.trim().slice(0, 200) } : undefined;
}

function trackingReceipt(request: CandidateTrackingRequestResult): RequestTrackingActionResult | null {
  if (isRemoteAcquisitionReceipt(request)) return { status: request.status === "already_running_on_peer" ? "active_workflow" : "requested",
    message: describeAcquisitionReceipt(request),
    queueLabel: request.status === "queued_waiting_for_peer" ? "等待主设备上线" :
      request.status === "dispatched_to_peer" ? "已派单" : request.status === "already_running_on_peer" ? "主设备处理中" : "已排队" };
  if (request.status !== "unsupported") return null;
  return request.code === "llm_not_configured" ? { status: "llm_not_configured", message: request.message } :
    { status: "unsupported", message: request.message, ...(request.code ? { code: request.code } : {}) };
}

async function connectorActionForOwner<T>(
  mutate: (repository: ReturnType<typeof import("../lib/workflow-runtime").getWorkflowRepository>, accountId: string) => Promise<T>,
  action: "manage" | "dismiss" | "preview" = "manage",
): Promise<T | { ok: false; message: string }> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { requireAuthenticatedAccountId, isAccountOwner, getWorkflowRepository } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repo = getWorkflowRepository();
    if (!(await isAccountOwner(accountId, repo))) return { ok: false, message: "仅站点所有者可以管理资源连接器。" };
    if (action !== "dismiss" && !(await canManageCinema(accountId, repo))) {
      return { ok: false, message: CINEMA_MANAGED_MESSAGE };
    }
    const result = await mutate(repo, accountId);
    if (action !== "preview") revalidatePath("/settings");
    return result;
  } catch {
    return { ok: false, message: "无法更新资源连接器，请稍后重试。" };
  }
}

export async function addConnectorAction(input: import("../lib/connector-registry").ServiceInput) {
  return connectorActionForOwner((repo, accountId) => addOrUpdateConnector(repo, accountId, input));
}

export async function previewSourceAction(input: import("../lib/source-import").SourceImport) {
  return connectorActionForOwner(async (_repo, accountId) => {
    const { readSourceImport } = await import("../lib/source-import");
    const { claimProbe } = await import("../lib/connector-registry");
    if (input.kind === "url" && !claimProbe(accountId)) return { ok: false, message: "请求较频繁，请稍后重试。" } as const;
    return readSourceImport(input);
  }, "preview");
}

export async function installSourceAction(input: JsonSourceInstall) {
  return connectorActionForOwner((repo, accountId) => saveJsonSource(repo, accountId, input));
}

export async function verifyConnectorAction(connectorId: string, revision: number, input: unknown) {
  return connectorActionForOwner(async (repo, accountId) => {
    const { ConnectorSearchRequestSchema } = await import("@media-track/workflow");
    const { recheckConnector } = await import("../lib/connector-registry");
    const parsed = ConnectorSearchRequestSchema.safeParse(input);
    if (!parsed.success || parsed.data.mediaContext?.mediaType === "movie" && parsed.data.mediaContext.season !== undefined) {
      return { ok: false, message: "请检查片名、作品编号和季集。" } as const;
    }
    const result = await recheckConnector(repo, accountId, connectorId, revision, parsed.data,
      { recheck: () => canManageCinema(accountId, repo) });
    if (!result.ok) return result;
    if (!result.check) return { ok: false, message: "未收到检测结果，请稍后重试。" } as const;
    return { ok: true, check: result.check } as const;
  });
}

export async function verifyProwlarrAction(keyword: string) {
  return connectorActionForOwner(async (repo, accountId) => {
    const { ConnectorSearchRequestSchema } = await import("@media-track/workflow");
    const { getAccountScopedSettings, getProwlarrConfig, prowlarrCheckFingerprint, PROWLARR_LAST_MATCH_SETTING_KEY } =
      await import("../lib/workflow-runtime");
    const { claimProbe } = await import("../lib/connector-registry");
    const { verifyDiscoverySource } = await import("../lib/discovery-verification");
    const parsed = ConnectorSearchRequestSchema.safeParse({ keyword });
    if (!parsed.success) return { ok: false, message: "请输入有效的测试片名。" } as const;
    const settings = getAccountScopedSettings(accountId, repo);
    const { baseURL, apiKey } = await getProwlarrConfig(settings);
    if (!baseURL || !apiKey) return { ok: false, message: "请先保存地址与密钥。" } as const;
    if (!claimProbe(accountId)) return { ok: false, message: "检测过于频繁，请稍后重试。" } as const;
    const started = Date.now();
    const check = await verifyDiscoverySource({ connectors: [], prowlarr: { baseURL, apiKey } },
      "prowlarr", { keyword: parsed.data.keyword }, ["magnet"]);
    const current = await getProwlarrConfig(settings);
    if (current.baseURL !== baseURL || current.apiKey !== apiKey || !await canManageCinema(accountId, repo)) {
      return { ok: false, message: "配置已变化，请重新检测。" } as const;
    }
    if (check.media?.status === "found" && check.media.matched?.includes("magnet")) {
      await repo.setAccountSetting(accountId, PROWLARR_LAST_MATCH_SETTING_KEY, `${prowlarrCheckFingerprint(baseURL, apiKey)}:${started}`);
    }
    return { ok: true, check } as const;
  });
}

export async function toggleConnectorAction(input: { connectorId: string; enabled: boolean }) {
  return connectorActionForOwner((repo, accountId) => setConnectorEnabled(repo, accountId, input.connectorId, input.enabled));
}

export async function reprobeConnectorAction(connectorId: string) {
  return connectorActionForOwner((repo, accountId) => reprobeConnector(repo, accountId, connectorId));
}

export async function removeConnectorAction(connectorId: string) {
  return connectorActionForOwner((repo, accountId) => removeConnector(repo, accountId, connectorId));
}

export async function dismissLegacyDiscoveryUpgradeHintAction() {
  return connectorActionForOwner(async (repo, accountId) => {
    const { LEGACY_DISCOVERY_HINT_DISMISSED_KEY } = await import("../lib/workflow-runtime");
    await repo.setAccountSetting(accountId, LEGACY_DISCOVERY_HINT_DISMISSED_KEY, "1");
    return { ok: true } as const;
  }, "dismiss");
}

export interface TestStorageConnectionResult {
  ok: boolean;
  status: "active" | "frozen";
  message: string;
}

/** Settings "测试连接": probe a drive's cookie. A dead cookie freezes the drive
 *  (no acquisition/patrol until re-bound); a healthy one reactivates it. */
export async function testStorageConnectionAction(
  storageId: string,
): Promise<TestStorageConnectionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  const { testConnection, getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  const accountId = await requireAuthenticatedAccountId();
  if (!(await canRefreshCinemaDrive(accountId, storageId, getWorkflowRepository()))) {
    return { ok: false, status: "frozen", message: CINEMA_MANAGED_MESSAGE };
  }
  const result = await testConnection(accountId, storageId);
  revalidatePath("/settings");
  return result;
}

export interface UnbindStorageActionResult {
  ok: boolean;
  message: string;
}

/** Settings「取消绑定」: hard-remove the drive from the account (frees the physical
 *  drive + drops its cookie), keeping tracking data so re-binding the same drive
 *  restores it. Refused while the drive has an in-flight acquisition. */
export async function unbindStorageAction(storageId: string): Promise<UnbindStorageActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  const {
    requireAuthenticatedAccountId,
    getWorkflowRepository,
    clearPan115GlobalMirrorForUnboundDrive,
  } = await import("../lib/workflow-runtime");
  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const repository = getWorkflowRepository();
  if (!(await canManageCinema(accountId, repository))) return { ok: false, message: CINEMA_MANAGED_MESSAGE };

  // Atomic ownership + active-run guard (closes TOCTOU between check and delete).
  const result = await repository.tryUnbindConnectedStorage(accountId, storageId);
  if (!result.ok) {
    if (result.reason === "active_runs") {
      return { ok: false, message: "该盘还有获取任务在进行，完成或取消后再取消绑定。" };
    }
    return { ok: false, message: "未找到该网盘。" };
  }

  if (result.storage.provider === "pan115") {
    // Best-effort: unbind already committed; mirror cleanup must not fail the action.
    try {
      await clearPan115GlobalMirrorForUnboundDrive(result.storage.providerUid, repository);
    } catch {
      // leave stale mirror; next bind/unbind or cookie probe can reconcile
    }
  }

  revalidatePath("/settings");
  revalidatePath("/");
  return { ok: true, message: "已取消绑定（追踪记录已保留，重新绑定同一块盘即可恢复）。" };
}

export interface ConnectQuarkActionResult {
  ok: boolean;
  message: string;
}

/** Settings "添加网盘 → 夸克": bind a pasted 夸克 cookie as a new drive. */
export async function connectQuarkAction(cookie: string): Promise<ConnectQuarkActionResult> {
  await assertHostSettingsAccess();
  return connectCloudFamilyCookieAction(cookie, "quark");
}

/** Settings "添加网盘 → UC网盘": bind a pasted UC cookie as a new drive. Same
 *  family protocol as 夸克, so it reuses the whole connect/probe/provision path. */
export async function connectUcAction(cookie: string): Promise<ConnectQuarkActionResult> {
  await assertHostSettingsAccess();
  return connectCloudFamilyCookieAction(cookie, "uc");
}

/** Shared body for the 阿里云盘族 (夸克 / UC) cookie actions — the two differ only
 *  in which runtime function runs and the label in the success message. */
async function connectCloudFamilyCookieAction(
  cookie: string,
  provider: "quark" | "uc",
): Promise<ConnectQuarkActionResult> {
  assertNotDemo();
  const label = provider === "uc" ? "UC网盘" : "夸克网盘";
  try {
    const { connectQuarkCookie, connectUcCookie } = await import("../lib/workflow-runtime");
    const { providerUid } = await (provider === "uc" ? connectUcCookie(cookie) : connectQuarkCookie(cookie));
    revalidatePath("/settings");
    return { ok: true, message: `${label}已连接（账号 ${providerUid.slice(0, 10)}…）。` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Settings "添加网盘 → 光鸭": bind a pasted access_token + refresh_token as a new
 *  drive. Mirrors connectQuarkAction; the token blob is validated + provisioned in
 *  connectGuangYa (workflow-runtime). */
export async function connectGuangYaAction(
  accessToken: string,
  refreshToken: string,
): Promise<ConnectQuarkActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { connectGuangYa } = await import("../lib/workflow-runtime");
    const { providerUid } = await connectGuangYa(accessToken, refreshToken);
    revalidatePath("/settings");
    return { ok: true, message: `光鸭云盘已连接（账号 ${providerUid.slice(0, 10)}…）。` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Settings "添加网盘 → 天翼": bind a pasted SSON cookie as a new drive. Mirrors
 *  connectGuangYaAction; the SSON is exchanged for a full session (personal +
 *  family credentials) + bound in connectTianyiSson (workflow-runtime). QR-scan
 *  binds via the /api/tianyi/qrcode/confirm route (completeTianyiQrLogin). */
export async function connectTianyiSsonAction(sson: string): Promise<ConnectQuarkActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { connectTianyiSson } = await import("../lib/workflow-runtime");
    const { providerUid } = await connectTianyiSson(sson);
    revalidatePath("/settings");
    return { ok: true, message: `天翼云盘已连接（账号 ${providerUid.slice(0, 10)}…）。` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Settings "添加网盘 → 123网盘": bind a pasted 90-day login token as a new drive.
 *  Mirrors connectTianyiSsonAction; the token is probed (listFiles on the root) +
 *  bound in connectPan123Token (workflow-runtime). QR-scan binds via the
 *  /api/pan123/qrcode/confirm route (completePan123QrLogin, Task 8). */
export async function connectPan123TokenAction(token: string): Promise<ConnectQuarkActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { connectPan123Token } = await import("../lib/workflow-runtime");
    const { providerUid } = await connectPan123Token(token);
    revalidatePath("/settings");
    return { ok: true, message: `123网盘已连接（账号 ${providerUid.slice(0, 10)}…）。` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export interface RequestTrackingActionResult {
  queueLabel?: string;
  status:
    | "requested"
    | "already_tracked"
    | "active_workflow"
    | "reserved"
    | "unsupported"
    // Acquire-time LLM pre-check (issue #52): no live model configured, so nothing
    // was enqueued. The UI surfaces `message` and keeps the 获取 control clickable
    // (NOT flipped to 获取中/已请求) — it is a not-started result, like `unsupported`.
    | "llm_not_configured";
  message: string;
  code?: DiscoveryEligibilityFailureCode | AcquisitionUnavailableCode;
}

export async function requestTrackingAction(input?: {
  candidateId?: string;
  title?: string;
  currentState?: "can_request" | "already_tracked" | "active_workflow" | "can_reserve" | "reserved";
  /** Tree model: the active workspace drive — acquisition lands HERE, not the primary. */
  storageId?: string;
}): Promise<RequestTrackingActionResult> {
  assertNotDemo();
  if (input?.currentState === "already_tracked") {
    return {
      status: "already_tracked",
      message: "已追踪，后台会继续按缺集状态检查。",
    };
  }

  if (input?.currentState === "active_workflow") {
    return {
      status: "active_workflow",
      message: "获取任务已在运行中，不会重复创建。",
    };
  }

  if (input?.currentState === "reserved") {
    return {
      status: "reserved",
      message: "已预定，上映后会自动获取并通知你。",
    };
  }

  // 预定 an unreleased film — track it without running the agent now.
  if (input?.currentState === "can_reserve" && input?.candidateId) {
    const request = await reserveCandidate(input.candidateId, input.storageId);
    if (request.status === "unsupported") {
      return { status: "unsupported", message: request.message };
    }
    if (request.status === "already_running") {
      return { status: "active_workflow", message: "获取任务已在运行中，不会重复创建。" };
    }
    if (request.status === "already_tracked") {
      return { status: "already_tracked", message: "已追踪，后台会继续按缺集状态检查。" };
    }
    revalidatePath("/");
    return { status: "reserved", message: "已预定，上映后会自动获取并通知你。" };
  }

  if (input?.candidateId) {
    const request = await queueCandidateTracking(input.candidateId, input.storageId, undefined, orderLabel(input.title));
    const receipt = trackingReceipt(request);
    if (receipt) return receipt;
    if (request.status === "already_tracked") {
      return {
        status: "already_tracked",
        message: "已追踪，后台会继续按缺集状态检查。",
      };
    }
    if (request.status === "already_running") {
      return {
        status: "active_workflow",
        message: "获取任务已在运行中，不会重复创建。",
      };
    }
    revalidatePath("/");
    return {
      status: "requested",
      message: "已加入后台队列，完成后会通知你。"
    };
  }

  return {
    status: "requested",
    message: "已收到获取请求。",
  };
}

export async function requestSeriesAction(input: {
  candidateId: string;
  title?: string;
  // Tree model: the active workspace drive — REQUIRED (value may be undefined =
  // primary) so a non-primary acquisition can't silently mis-route. See note on
  // requestSeasonAction.
  storageId: string | undefined;
}): Promise<RequestTrackingActionResult> {
  assertNotDemo();
  const request = await queueCandidateSeries(input.candidateId, input.storageId, undefined, orderLabel(input.title));
  const receipt = trackingReceipt(request);
  if (receipt) return receipt;
  if (request.status === "already_tracked") {
    return { status: "already_tracked", message: "全剧已追踪，后台会继续按缺集状态检查。" };
  }
  if (request.status === "already_running") {
    return { status: "active_workflow", message: "全剧获取任务已在运行中。" };
  }
  revalidatePath("/");
  return { status: "requested", message: "全剧获取已加入后台队列。" };
}

export interface ForeignWorkImportActionResult {
  status: "imported" | "failed";
  message: string;
}

export async function importForeignWorkAction(input: {
  workflowRunId: string;
  providerFileIds: string[];
  movieTitle: string;
  year: number;
}): Promise<ForeignWorkImportActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  const workflowRunId = typeof input.workflowRunId === "string" ? input.workflowRunId.trim() : "";
  if (!workflowRunId) {
    return { status: "failed", message: "缺少有效的工作流标识。" };
  }
  const movieTitle = input.movieTitle.trim();
  const year = Number(input.year);
  if (!movieTitle || !Number.isInteger(year) || year < 1880 || year > 2100) {
    return { status: "failed", message: "请填写有效的电影名称与年份。" };
  }
  if (input.providerFileIds.length === 0) {
    return { status: "failed", message: "没有可入库的文件。" };
  }
  const { importForeignWorkFiles, isUpdateInProgress, UpdateInProgressError } = await import("../lib/workflow-runtime");
  // A container swap mid-import leaves a half-moved folder the retry can't finish. Refuse
  // upfront while the updater holds new work; importForeignWorkFiles rechecks the hold once
  // it is counted in flight and throws UpdateInProgressError if the hold was taken in the
  // gap between here and there, so the swap handshake cannot win that race.
  if (isUpdateInProgress()) {
    return { status: "failed", message: "正在更新，更新完成后再入库。" };
  }
  try {
    await importForeignWorkFiles({
      workflowRunId,
      providerFileIds: input.providerFileIds,
      movieTitle,
      year,
    });
    revalidatePath("/feed");
    revalidatePath("/notifications");
    return {
      status: "imported",
      message: `已入库到 ${movieTitle} (${year})。`,
    };
  } catch (error) {
    if (error instanceof UpdateInProgressError) {
      return { status: "failed", message: "正在更新，更新完成后再入库。" };
    }
    return { status: "failed", message: `入库失败：${String(error)}` };
  }
}

export async function requestSeasonAction(input: {
  tmdbId: number;
  title?: string;
  seasonNumber: number;
  // Tree model: the active workspace drive — acquisition lands HERE, not the
  // primary. REQUIRED (value may be undefined = primary) so every call site must
  // consciously thread the workspace; an omitted storageId silently mis-routes a
  // non-primary (e.g. quark) acquisition to the primary drive and the run never
  // shows on the workspace the user is looking at.
  storageId: string | undefined;
}): Promise<RequestTrackingActionResult> {
  assertNotDemo();
  const { queueSeasonTracking } = await import("../lib/library-catalog");
  const request = await queueSeasonTracking(input.tmdbId, input.seasonNumber, input.storageId, orderLabel(input.title));
  const receipt = trackingReceipt(request);
  if (receipt) return receipt;
  if (request.status === "already_tracked") {
    return { status: "already_tracked", message: "本季已追踪。" };
  }
  if (request.status === "already_running") {
    return { status: "active_workflow", message: "本季获取任务已在运行中。" };
  }
  revalidatePath(`/show/${input.tmdbId}`);
  revalidatePath("/");
  return { status: "requested", message: `第 ${input.seasonNumber} 季已加入后台队列。` };
}

export async function requestRemainingAction(input: {
  tmdbId: number;
  // Tree model: the active workspace drive — REQUIRED (value may be undefined =
  // primary) so a non-primary acquisition can't silently mis-route. See note on
  // requestSeasonAction.
  storageId: string | undefined;
}): Promise<RequestTrackingActionResult> {
  assertNotDemo();
  const { requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  await requireAuthenticatedAccountId();
  const { queueRemainingSeasons } = await import("../lib/library-catalog");
  const request = await queueRemainingSeasons(input.tmdbId, input.storageId);
  const receipt = trackingReceipt(request);
  if (receipt) return receipt;
  if (request.status === "already_tracked") {
    return { status: "already_tracked", message: "所有季都已在追踪。" };
  }
  if (request.status === "already_running") {
    return { status: "active_workflow", message: "获取任务已在运行中。" };
  }
  revalidatePath(`/show/${input.tmdbId}`);
  revalidatePath("/");
  return { status: "requested", message: "剩余季已加入后台队列。" };
}

export async function untrackTitleAction(input: {
  tmdbId: number;
  // Tree model: REQUIRED (value may be undefined = primary) so the active
  // workspace is always threaded — untrack must act on the drive being viewed.
  storageId: string | undefined;
  // Disambiguates TMDB's movie/tv id namespaces (same number can be both) so
  // untracking a series never deletes a movie with the same id, and vice versa.
  mediaKind: "movie" | "tv";
  seasonNumber?: number;
  deleteDriveFiles?: boolean;
}): Promise<{
  status: "untracked" | "not_found" | "in_flight";
  message: string;
  fileCleanup?: import("../lib/workflow-runtime").UntrackFileCleanupSummary;
}> {
  assertNotDemo();
  const { requireAuthenticatedAccountId, untrackTrackedTitle } = await import("../lib/workflow-runtime");
  const { formatUntrackMessage } = await import("../lib/untrack-summary");
  await requireAuthenticatedAccountId();
  const deleteDriveFiles = input.deleteDriveFiles === true;
  const result = deleteDriveFiles
    ? await untrackTrackedTitle(
        input.tmdbId,
        input.storageId,
        input.mediaKind,
        input.seasonNumber,
        { deleteDriveFiles: true },
      )
    : await untrackTrackedTitle(
        input.tmdbId,
        input.storageId,
        input.mediaKind,
        input.seasonNumber,
      );
  revalidatePath("/");
  revalidatePath(`/show/${input.tmdbId}`);
  const message = formatUntrackMessage({
    status: result.status,
    deleteDriveFiles,
    ...(result.fileCleanup ? { fileCleanup: result.fileCleanup } : {}),
  });
  return {
    status: result.status,
    message,
    ...(result.fileCleanup ? { fileCleanup: result.fileCleanup } : {}),
  };
}

export interface PushSettingsActionResult {
  success: boolean;
  message?: string;
  sentTo?: string[];
}

export async function savePushSettingsAction(
  settings: Record<string, string>,
): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    const { validatePushChannelInput } = await import("../lib/llm-endpoint-guard");
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    const isOwner = await resolveCurrentIsOwner();

    const keys = ["bark", "serverchan", "wecom", "webhook"] as const;
    const validated: Array<{ key: (typeof keys)[number]; value: string }> = [];
    for (const key of keys) {
      const value = settings[key]?.trim();
      // Only write channels the user actually typed into. An empty field means
      // "leave unchanged" — the saved key stays masked and intact, never wiped.
      // Per-account (the worker reads each notification's account push config via
      // the scoped facade: account → global → env).
      if (value) {
        const check = await validatePushChannelInput(key, value, { isOwner, strictDns: false });
        if (!check.ok) {
          return { success: false, message: check.message };
        }
        validated.push({ key, value });
      }
    }
    for (const item of validated) {
      await repository.setAccountSetting(accountId, `push_${item.key}`, item.value);
    }

    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

const PUSH_CHANNEL_KEYS = ["bark", "serverchan", "wecom", "webhook"] as const;

/**
 * Wipe a saved push channel. Empty-on-save means "leave unchanged" (so a masked
 * key is never clobbered), which left no way to REMOVE a channel — this is that
 * affordance. Storing "" makes the channel read back as unconfigured.
 */
export async function clearPushChannelAction(key: string): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  if (!(PUSH_CHANNEL_KEYS as readonly string[]).includes(key)) {
    return { success: false, message: "未知的推送渠道" };
  }
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    await repository.setAccountSetting(accountId, `push_${key}`, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function beginStandaloneCinemaAction(): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  const { requireAuthenticatedAccountId, getWorkflowRepository } = await import("../lib/workflow-runtime");
  const { CINEMA_STARTED_KEY, shouldOfferCinemaSetup } = await import("../lib/cinema-start");
  const accountId = await requireAuthenticatedAccountId();
  const repo = getWorkflowRepository();
  if (!await shouldOfferCinemaSetup(repo, accountId)) return { success: false, message: "本机设置已更改，请重新打开片库。" };
  await repo.setAccountSetting(accountId, CINEMA_STARTED_KEY, "1");
  revalidatePath("/");
  return { success: true };
}

export async function saveDesktopAutoplayAction(enabled: boolean): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  if (!resolveIsDesktop() || typeof enabled !== "boolean") return { success: false, message: "仅支持在本机修改。" };
  const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  await requireAuthenticatedAccountId();
  await getWorkflowRepository().setSetting(DESKTOP_AUTOPLAY_KEY, enabled ? "1" : "0");
  revalidatePath("/settings");
  return { success: true };
}

export async function saveDailySweepTimesAction(times: string[]): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  if (!Array.isArray(times) || times.length === 0) {
    return { success: false, message: "至少保留一个时间点" };
  }
  const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
  // trim 后逐项校验；任何一项非法就整体拒绝——静默丢弃会让「已保存」和实际
  // 存储不一致（自定义客户端发脏值时尤其误导）。
  const trimmed = times.map((t) => (typeof t === "string" ? t.trim() : ""));
  if (trimmed.some((t) => !HHMM.test(t))) {
    return { success: false, message: "时间格式应为 HH:MM" };
  }
  const clean = [...new Set(trimmed)].sort();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "请先登录后再修改定时巡检时间。" };
    }
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      DAILY_SWEEP_TIMES_SETTING_KEY,
      MAX_DAILY_SWEEP_TIMES,
    } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    if (clean.length > MAX_DAILY_SWEEP_TIMES) {
      return { success: false, message: `最多 ${MAX_DAILY_SWEEP_TIMES} 个时间点` };
    }
    await repository.setSetting(DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify(clean));
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function savePatrolConcurrencyAction(value: number): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "请先登录后再修改巡检并发上限。" };
    }
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      PATROL_CONCURRENCY_SETTING_KEY,
      MAX_PATROL_CONCURRENCY,
    } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    if (!Number.isInteger(value) || value < 1 || value > MAX_PATROL_CONCURRENCY) {
      return { success: false, message: `只能是 1 到 ${MAX_PATROL_CONCURRENCY}` };
    }
    await repository.setSetting(PATROL_CONCURRENCY_SETTING_KEY, String(value));
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

/** Legacy caller: acknowledge the background sweep without waiting for its results. */
export async function runPatrolNowAction(): Promise<ManualPatrolResponse> {
  await assertHostSettingsAccess();
  assertNotDemo();
  const { requestManualPatrol } = await import("../lib/manual-patrol");
  return (await requestManualPatrol()).body;
}

export async function savePreferredLanguageAction(
  language: string,
): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId, PREFERRED_LANGUAGE_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    const trimmed = language.trim();
    if (repository.compareAndSetAccountSettingsBatch) {
      const { updateWorkspacePreferences } = await import("../lib/cue/cue-workspace");
      const res = await updateWorkspacePreferences(repository, accountId, { preferredLanguage: trimmed || "中文" });
      if (!res.ok) return { success: false, message: `保存失败：${res.reason}` };
      if (!trimmed) {
        await repository.setAccountSetting(accountId, PREFERRED_LANGUAGE_SETTING_KEY, "");
      }
      return { success: true };
    }
    await repository.setAccountSetting(
      accountId,
      PREFERRED_LANGUAGE_SETTING_KEY,
      trimmed,
    );
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function saveQualityPreferenceAction(
  quality: string,
): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      QUALITY_PREFERENCE_SETTING_KEY,
      SELECTION_PREFERENCE_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    const trimmed = quality.trim();
    const normalizedQuality = trimmed === "high" || trimmed === "medium" ? trimmed : "";
    if (repository.compareAndSetAccountSettingsBatch) {
      const { updateWorkspacePreferences } = await import("../lib/cue/cue-workspace");
      const watchMode = normalizedQuality === "high" ? "4k" : normalizedQuality === "medium" ? "1080p" : "any";
      const res = await updateWorkspacePreferences(repository, accountId, { qualityWatchMode: watchMode });
      if (!res.ok) return { success: false, message: `保存失败：${res.reason}` };
      if (!normalizedQuality) {
        await repository.setAccountSetting(accountId, QUALITY_PREFERENCE_SETTING_KEY, "");
      }
      return { success: true };
    }
    // Match `/api/cue/preferences` `qualityWatchMode` semantics: switching to 4K / 1080p / 不限
    // clears any custom `selection_preference` override so the chosen quality mode genuinely applies.
    if (repository.setAccountSettingsBatch) {
      await repository.setAccountSettingsBatch(accountId, [
        { key: QUALITY_PREFERENCE_SETTING_KEY, value: normalizedQuality },
        { key: SELECTION_PREFERENCE_SETTING_KEY, value: "" },
      ]);
    } else {
      await repository.setAccountSetting(accountId, QUALITY_PREFERENCE_SETTING_KEY, normalizedQuality);
      await repository.setAccountSetting(accountId, SELECTION_PREFERENCE_SETTING_KEY, "");
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export interface ToggleAutoChaseResult {
  ok: boolean;
  paused: boolean;
  message?: string;
}

/** Non-destructively pause or resume daily auto-chase patrol for a tracked TV/anime show.
 *  NEVER deletes `tracked_seasons`, library entries, or cloud files. */
export async function toggleAutoChaseAction(input: {
  tmdbId: number;
  enabled: boolean;
}): Promise<ToggleAutoChaseResult> {
  assertNotDemo();
  const tmdbId = Number(input.tmdbId);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return { ok: false, paused: !input.enabled, message: "无效的剧集编号" };
  }
  try {
    const { requireAuthenticatedAccountId, setPausedAutoChase } = await import(
      "../lib/workflow-runtime"
    );
    const accountId = await requireAuthenticatedAccountId();
    await setPausedAutoChase(accountId, tmdbId, !input.enabled);
    revalidatePath("/feed");
    revalidatePath("/spaces");
    return { ok: true, paused: !input.enabled };
  } catch (error) {
    return {
      ok: false,
      paused: !input.enabled,
      message: `保存追更状态失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function saveSelectionPreferenceAction(
  preference: string,
): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { normalizeSelectionPreference, SELECTION_PREFERENCE_MAX_LENGTH } = await import(
      "@media-track/workflow"
    );
    const normalized = normalizeSelectionPreference(preference);
    if (normalized.length > SELECTION_PREFERENCE_MAX_LENGTH) {
      return {
        success: false,
        message: `选源要求最多 ${SELECTION_PREFERENCE_MAX_LENGTH} 字（当前 ${normalized.length} 字）`,
      };
    }
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      SELECTION_PREFERENCE_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if (repository.compareAndSetAccountSettingsBatch) {
      const { updateWorkspacePreferences } = await import("../lib/cue/cue-workspace");
      const res = await updateWorkspacePreferences(repository, accountId, { selectionPreference: normalized });
      if (!res.ok) return { success: false, message: `保存失败：${res.reason}` };
      return { success: true };
    }
    await repository.setAccountSetting(
      accountId,
      SELECTION_PREFERENCE_SETTING_KEY,
      normalized,
    );
    return { success: true };
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error ? error.message : `保存失败：${String(error)}`,
    };
  }
}

export async function saveLlmConfigAction(input: {
  baseURL: string;
  modelId: string;
  apiKey: string;
  clearApiKey?: boolean;
  keylessKilo?: boolean;
}): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const {
      BUILTIN_FALLBACK_CATALOG,
      FREE_LLM_PRESET,
      evaluateModelCapability,
      fetchDistilledModelCatalog,
      isModelGateBlocked,
      normalizeLlmBaseUrl,
      sanitizeLlmApiKey,
    } = await import("@media-track/workflow");
    const { normalizeKiloModelId } = await import("@media-track/workflow/model-gate-shared");
    const { getKeylessKiloModelError } = await import("../lib/llm-providers");
    const { resolveAndValidateLlmEndpoint, sameLlmOrigin } = await import("../lib/llm-endpoint-guard");
    const {
      getAccountScopedSettings,
      getLlmConfig,
      getWorkflowRepository,
      kiloKeyBinding,
      requireAuthenticatedAccountId,
      resolveLlmRequestApiKey,
      LLM_BASE_URL_SETTING_KEY,
      LLM_MODEL_ID_SETTING_KEY,
      LLM_API_KEY_SETTING_KEY,
      LLM_KILO_KEY_BINDING_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    const isOwner = true;
    const baseURL = input.keylessKilo ? FREE_LLM_PRESET.baseURL : normalizeLlmBaseUrl(input.baseURL);

    if (baseURL) {
      const checked = await resolveAndValidateLlmEndpoint(baseURL, {
        blockPrivateAndLoopback: !isOwner,
        requireHttps: !isOwner,
      });
      if (!checked.ok && checked.reason !== "dns_failed") {
        return { success: false, message: checked.error };
      }
    }

    const cleanModelId = baseURL ? normalizeKiloModelId(baseURL, input.modelId) : "";
    const previousBaseURL = normalizeLlmBaseUrl(
      (await repository.getAccountSetting(accountId, LLM_BASE_URL_SETTING_KEY)) ?? "",
    );
    const originChanged = !sameLlmOrigin(baseURL, previousBaseURL);
    const targetsKiloOrigin = sameLlmOrigin(baseURL, FREE_LLM_PRESET.baseURL);
    const submittedKey = sanitizeLlmApiKey(input.apiKey);
    const savedConfig = !originChanged && !submittedKey && !input.keylessKilo && !input.clearApiKey
      ? await getLlmConfig(getAccountScopedSettings(accountId, repository))
      : undefined;
    const effectiveApiKey = resolveLlmRequestApiKey({
      ...input,
      baseURL,
      ...(savedConfig?.apiKey ? { savedApiKey: savedConfig.apiKey } : {}),
      ...(savedConfig?.baseURL ? { savedBaseURL: savedConfig.baseURL } : {}),
    });
    const kiloError = getKeylessKiloModelError(baseURL, cleanModelId, effectiveApiKey);
    if (kiloError) return { success: false, message: kiloError };

    let verdict: ReturnType<typeof evaluateModelCapability> | null = null;
    if (baseURL && cleanModelId) {
      const catalog = await fetchDistilledModelCatalog({ timeoutMs: 2_500 }).catch(
        () => BUILTIN_FALLBACK_CATALOG,
      );
      verdict = evaluateModelCapability({
        baseURL,
        modelId: cleanModelId,
        catalog,
      });
      // Evaluate BEFORE persisting: refuse to write explicitly incapable models (no tool_call / <128K context),
      // while allowing the built-in free fallback preset and warning-only outdated/deprecated models.
      if (verdict.status !== "free_fallback" && isModelGateBlocked(verdict)) {
        return {
          success: false,
          message: `该模型未通过能力门禁，无法保存：${verdict.summary}`,
        };
      }
    }

    const updates: Array<{ key: string; value: string }> = [
      { key: LLM_BASE_URL_SETTING_KEY, value: baseURL },
      { key: LLM_MODEL_ID_SETTING_KEY, value: cleanModelId },
    ];
    // Write the resolved key with its URL, even on blank-keep. Otherwise a save
    // racing this one could leave its credential attached to our endpoint.
    updates.push(
      { key: LLM_API_KEY_SETTING_KEY, value: effectiveApiKey },
      { key: LLM_KILO_KEY_BINDING_SETTING_KEY, value: targetsKiloOrigin && effectiveApiKey ? kiloKeyBinding(effectiveApiKey) : "" },
    );

    if (repository.setAccountSettingsBatch) {
      await repository.setAccountSettingsBatch(accountId, updates);
    } else {
      const isApiKeyClear = (item: { key: string; value: string }) =>
        item.key === LLM_API_KEY_SETTING_KEY && item.value === "";
      const hasNewApiKey = updates.some(
        (item) => item.key === LLM_API_KEY_SETTING_KEY && item.value !== "",
      );
      if (originChanged && hasNewApiKey) {
        // Clear old provider's key BEFORE writing the new baseURL so a concurrent read
        // or mid-write failure can never expose the old key to the new domain.
        await repository.setAccountSetting(accountId, LLM_API_KEY_SETTING_KEY, "");
      }
      const sequentialOrder = [
        ...updates.filter(isApiKeyClear),
        ...updates.filter((item) => !isApiKeyClear(item)),
      ];
      for (const item of sequentialOrder) {
        await repository.setAccountSetting(accountId, item.key, item.value);
      }
    }

    if (verdict && verdict.decision === "warn") {
      return { success: true, message: `已保存（能力提示：${verdict.summary}）` };
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function queueSpaceFillAction(input: {
  action: "acquire_movie" | "replace_source";
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  reason?: string | undefined;
  storageId?: string | undefined;
}): Promise<{ ok: boolean; status: string; message: string }> {
  await assertHostSettingsAccess();
  assertNotDemo();
  const { getActiveWorkspaceScope, getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  const accountId = await requireAuthenticatedAccountId();
  if (!(await canManageCinema(accountId, getWorkflowRepository()))) {
    return { ok: false, status: "forbidden", message: CINEMA_MANAGED_MESSAGE };
  }
  const { CueActionInputSchema, executeCueAction } = await import("../lib/cue/execute-action");
  const parsed = CueActionInputSchema.safeParse(input);
  if (!parsed.success || (parsed.data.action !== "acquire_movie" && parsed.data.action !== "replace_source")) {
    return { ok: false, status: "invalid", message: "操作参数无效" };
  }
  const scope = await getActiveWorkspaceScope(parsed.data.storageId);
  const res = await executeCueAction({
    input: parsed.data,
    accountId,
    scope,
  });
  return { ok: res.ok, status: res.status, message: res.message };
}

/** 一键换回出厂免费模型：把 FREE_LLM_PRESET 写进本账号 settings（与
 *  saveLlmConfigAction 同一落点），让生效配置立即回到出厂免费档。已存的
 *  API Key 不动 —— 免费池无 key 直连用不到它，用户以后再换成自己的服务时
 *  key 还在（与 saveLlmConfigAction 的 blank-keep 语义一致）。 */
export async function restoreFreeLlmAction(): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  // 覆盖前记旧值，用于失败时的补偿回滚：两次 setSetting（baseURL、modelId）之间
  // 若第二次失败，baseURL 已是 Kilo、modelId 仍旧值 —— 持续生效的混合配置，用户
  // 不重试就不会自愈。选补偿回滚而非 repository 事务：现有 repository 只有逐 key
  // setSetting，为这相邻两次写加批量事务 API 超出本 PR 范围；两次写之间失败概率
  // 极低，回滚已把后果从「持续混合配置」降为「无变化」。undefined = 连旧值都没
  // 读到（import/账号解析就失败，第一写从未发生）→ 没有可回滚的状态，别乱写库。
  let previousBaseUrl: string | null | undefined;
  let resolvedAccountId: string | undefined;
  try {
    const { FREE_LLM_PRESET, normalizeLlmBaseUrl } = await import("@media-track/workflow");
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      LLM_BASE_URL_SETTING_KEY,
      LLM_MODEL_ID_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    resolvedAccountId = accountId;
    previousBaseUrl = await repository.getAccountSetting(accountId, LLM_BASE_URL_SETTING_KEY);
    // baseURL 走与 saveLlmConfigAction 相同的 normalize，保证写库值与
    // resolveAgentModelConfig 回落形态逐字一致（isFreeLlmPreset 按此比较）。
    await repository.setAccountSetting(accountId, LLM_BASE_URL_SETTING_KEY, normalizeLlmBaseUrl(FREE_LLM_PRESET.baseURL));
    await repository.setAccountSetting(accountId, LLM_MODEL_ID_SETTING_KEY, FREE_LLM_PRESET.modelId);
    return { success: true };
  } catch (error) {
    // 第一写之后失败 → best-effort 把 baseURL 写回旧值。旧值为 null（从未配置）
    // 时写空串：getLlmConfig 把空串归一为 undefined，与 null 等价（saveLlmConfigAction
    // 的「整行清空」同一语义）。回滚自身失败只进日志，绝不掩盖/替换原始错误。
    if (previousBaseUrl !== undefined && resolvedAccountId) {
      try {
        const { getWorkflowRepository, LLM_BASE_URL_SETTING_KEY } = await import(
          "../lib/workflow-runtime"
        );
        await getWorkflowRepository().setAccountSetting(
          resolvedAccountId,
          LLM_BASE_URL_SETTING_KEY,
          previousBaseUrl ?? "",
        );
      } catch (rollbackError) {
        console.error(
          `[restore-free-llm-action] rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    // 内部细节（DB 报错、堆栈、路径）不回传浏览器 —— 与 web 端 runAction 的
    // 泛化错误边界同一思路（那边也是刻意丢掉异常只给固定文案）。原始错误进
    // 服务端日志供排查。
    console.error(`[restore-free-llm-action] failed: ${error instanceof Error ? error.message : String(error)}`);
    return { success: false, message: "换回失败，请稍后重试" };
  }
}

export async function saveTmdbApiKeyAction(apiKey: string): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId, TMDB_API_KEY_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    // Blank submit keeps the stored key (the form never echoes it back).
    const trimmed = apiKey.trim();
    if (trimmed) {
      await repository.setAccountSetting(accountId, TMDB_API_KEY_SETTING_KEY, trimmed);
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearTmdbApiKeyAction(): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId, TMDB_API_KEY_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    await repository.setAccountSetting(accountId, TMDB_API_KEY_SETTING_KEY, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function saveAssrtTokenAction(token: string): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      UnauthenticatedAccountError,
      ASSRT_TOKEN_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    let accountId: string;
    try {
      accountId = await requireAuthenticatedAccountId();
    } catch (err) {
      if (err instanceof UnauthenticatedAccountError) {
        return { success: false, message: "请先登录" };
      }
      throw err;
    }
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    const trimmed = token.trim();
    if (trimmed) {
      await repository.setAccountSetting(accountId, ASSRT_TOKEN_SETTING_KEY, trimmed);
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearAssrtTokenAction(): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      UnauthenticatedAccountError,
      ASSRT_TOKEN_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    let accountId: string;
    try {
      accountId = await requireAuthenticatedAccountId();
    } catch (err) {
      if (err instanceof UnauthenticatedAccountError) {
        return { success: false, message: "请先登录" };
      }
      throw err;
    }
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    await repository.setAccountSetting(accountId, ASSRT_TOKEN_SETTING_KEY, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function saveSubdlApiKeyAction(apiKey: string): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      UnauthenticatedAccountError,
      SUBDL_API_KEY_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    let accountId: string;
    try {
      accountId = await requireAuthenticatedAccountId();
    } catch (err) {
      if (err instanceof UnauthenticatedAccountError) {
        return { success: false, message: "请先登录" };
      }
      throw err;
    }
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    const trimmed = apiKey.trim();
    if (trimmed) {
      await repository.setAccountSetting(accountId, SUBDL_API_KEY_SETTING_KEY, trimmed);
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearSubdlApiKeyAction(): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      UnauthenticatedAccountError,
      SUBDL_API_KEY_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    let accountId: string;
    try {
      accountId = await requireAuthenticatedAccountId();
    } catch (err) {
      if (err instanceof UnauthenticatedAccountError) {
        return { success: false, message: "请先登录" };
      }
      throw err;
    }
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    await repository.setAccountSetting(accountId, SUBDL_API_KEY_SETTING_KEY, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function saveProwlarrConfigAction(input: {
  baseURL: string;
  apiKey: string;
}): Promise<{ success: true; baseURL: string; apiKeySet: boolean } | { success: false; message: string }> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "请先登录后再修改 Prowlarr 搜索源配置。" };
    }
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      writeAccountProwlarrConfig,
    } = await import("../lib/workflow-runtime");
    const { resolveAndValidateLlmEndpoint, validateLlmEndpointUrl } = await import("../lib/llm-endpoint-guard");
    const { normalizeDiscoveryBaseUrl } = await import("@media-track/workflow");
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    const trimmedBaseURL = input.baseURL.trim();
    const apiKey = input.apiKey.trim();

    if (trimmedBaseURL) {
      const staticCheck = validateLlmEndpointUrl(trimmedBaseURL);
      if (!staticCheck.ok) {
        return { success: false, message: `Prowlarr 地址无效：${staticCheck.error}` };
      }
      const dnsCheck = await resolveAndValidateLlmEndpoint(trimmedBaseURL);
      if (!dnsCheck.ok && dnsCheck.reason === "blocked_host") {
        return { success: false, message: `Prowlarr 地址无效：${dnsCheck.error}` };
      }
    }

    const { baseURL, apiKeySet } = await writeAccountProwlarrConfig(repository, accountId, {
      baseURL: trimmedBaseURL ? normalizeDiscoveryBaseUrl(trimmedBaseURL) : "",
      ...(apiKey && trimmedBaseURL ? { apiKey } : {}),
    });
    return { success: true, baseURL, apiKeySet };
  } catch {
    return { success: false, message: "无法保存，请检查服务地址。" };
  }
}

export async function clearProwlarrConfigAction(): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "请先登录后再修改 Prowlarr 搜索源配置。" };
    }
    const { getWorkflowRepository, requireAuthenticatedAccountId, writeAccountProwlarrConfig } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    await writeAccountProwlarrConfig(repository, accountId, { baseURL: "", apiKey: "" });
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function saveJevConfigAction(input: {
  apiKey: string;
  baseUrl: string;
}): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      getAccountScopedSettings,
      getJevConfig,
      getJevInheritedBaseUrl,
      JEV_API_KEY_SETTING_KEY,
      JEV_BASE_URL_SETTING_KEY,
      JEV_HEALTH_SETTING_KEY,
      JEV_PREFILTER_ENABLED_SETTING_KEY,
      JEV_PROBED_FOR_SETTING_KEY,
      jevConfigFingerprint,
      JEV_MODEL_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const { probeJev, validateJevBaseUrlFormat } = await import("../lib/jev-probe");
    const { sameLlmOrigin } = await import("../lib/llm-endpoint-guard");
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    // 留空 = 沿用当前**生效**的配置(account → 全局 → env) —— 与表单上「已设置」
    // 占位符同一条规则。只读 account 行的话,一个存在于全局作用域或 env 的 key
    // 会在这里被判成「没有 key」;而 enabled/health 只有这个 action 会写,于是
    // 纯 env 部署永远激活不了。
    const scoped = getAccountScopedSettings(accountId, repository);
    const effective = await getJevConfig(scoped);
    const typedKey = input.apiKey.trim();
    const typedUrl = input.baseUrl.trim();
    if (typedUrl) {
      const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
      if (!(await resolveCurrentIsOwner())) {
        return {
          success: false,
          message: "请先登录后再配置自定义 Jev Base URL。未保存。",
        };
      }
    }
    // 自定义地址只配**本账号自己的** Key。key 可能继承自实例(全局行或 env):允许
    // 「只改地址」,等于让任一账号把共享 Key 发到它自己挑的服务器——探活发一次,之后
    // 每次搜索都发(多用户)。读取端(getJevConfig)对这种状态同样视为未测、零调用。
    const ownKey = typedKey || (await repository.getAccountSetting(accountId, JEV_API_KEY_SETTING_KEY))?.trim() || "";
    if (typedUrl && !ownKey) {
      return {
        success: false,
        message:
          "自定义 Base URL 需要同时填你自己的 Key：当前用的是实例共享的 Jev Key，它只会发往实例配置的地址。清空 Base URL，或填上你自己的 Key 再保存。未保存。",
      };
    }
    // 留空的 URL 会存成 ""(=去掉 account 覆盖),保存后真正生效的是 全局 → env → 默认。
    // 探活必须打**那个**地址:沿用 effective.baseUrl 会打到即将被清掉的旧覆盖,
    // 于是一个从没测过的端点被记成 healthy + enabled。
    const baseUrl = typedUrl || (await getJevInheritedBaseUrl(repository));
    // 先跑便宜的格式校验:漏写 scheme 的地址否则要耗满 8s 探活,再换回一句
    // 含糊的「连不上」,而真正的问题是格式。只校验用户这次
    // 输入的地址:继承来的(全局/env)是运营方的配置,不拿 http 规则去拦它。
    if (typedUrl) {
      const format = validateJevBaseUrlFormat(typedUrl);
      if (!format.ok) return { success: false, message: format.message };
    }
    // Never forward a previously saved Jev API key to a DIFFERENT host/origin when submitted key is blank!
    const originChanged = !sameLlmOrigin(effective.baseUrl, baseUrl);
    if (!typedKey && originChanged) {
      return {
        success: false,
        message: "更换 Jev 接口地址（不同主机/域名）时，为防止旧 Key 发往新地址，请重新填写 Jev API Key。未保存。",
      };
    }
    const apiKey = typedKey || effective.apiKey || "";
    if (!apiKey) return { success: false, message: "需要 Jev API Key（OpenRouter 的 sk-or-… 或 TypeSafe 官方控制台的 Key 都可以）。" };
    // 存之前真打一次:一个打不通的 key 被保存后,预筛会在每次搜索上静默 fail-open,
    // 用户以为开了其实从没生效。
    const probe = await probeJev({ apiKey, baseUrl });
    if (!probe.ok) return { success: false, message: probe.message };
    // 只写用户**这次真输入**的内容:留空的 key 不重写(全局/env 的 key 不会被
    // 复制进 account 行),留空的 URL 写 ""=无覆盖(同 Prowlarr),否则今天的默认
    // 端点会被冻进 DB,日后改 env JEV_BASE_URL 也推不动它。
    // Origin change: clear old key BEFORE writing the new baseURL (or write atomically) so a
    // concurrent read can never pair the old key with the new host.
    if (originChanged && typedKey) {
      if (repository.setAccountSettingsBatch) {
        await repository.setAccountSettingsBatch(accountId, [
          { key: JEV_API_KEY_SETTING_KEY, value: typedKey },
          { key: JEV_BASE_URL_SETTING_KEY, value: typedUrl },
        ]);
      } else {
        await repository.setAccountSetting(accountId, JEV_API_KEY_SETTING_KEY, "");
        await repository.setAccountSetting(accountId, JEV_BASE_URL_SETTING_KEY, typedUrl);
        await repository.setAccountSetting(accountId, JEV_API_KEY_SETTING_KEY, typedKey);
      }
    } else {
      if (typedKey) await repository.setAccountSetting(accountId, JEV_API_KEY_SETTING_KEY, typedKey);
      await repository.setAccountSetting(accountId, JEV_BASE_URL_SETTING_KEY, typedUrl);
    }
    await repository.setAccountSetting(accountId, JEV_HEALTH_SETTING_KEY, "ok");
    // 记下这次探活的是哪套 key/URL:之后 env 换了 key 或端点挪了,读取端就把 "ok"
    // 当成未测(见 getJevConfig),而不是顶着旧结论让每次搜索静默 fail-open。
    await repository.setAccountSetting(accountId, JEV_PROBED_FOR_SETTING_KEY, jevConfigFingerprint(apiKey, baseUrl));
    await repository.setAccountSetting(accountId, JEV_MODEL_SETTING_KEY, probe.model);
    await repository.setAccountSetting(accountId, JEV_PREFILTER_ENABLED_SETTING_KEY, "1");
    return { success: true, message: `已连通（${probe.model}）` };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearJevConfigAction(): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      requireAuthenticatedAccountId,
      JEV_API_KEY_SETTING_KEY,
      JEV_BASE_URL_SETTING_KEY,
      JEV_HEALTH_SETTING_KEY,
      JEV_PREFILTER_ENABLED_SETTING_KEY,
      JEV_PROBED_FOR_SETTING_KEY,
      JEV_MODEL_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    for (const key of [JEV_API_KEY_SETTING_KEY, JEV_BASE_URL_SETTING_KEY, JEV_HEALTH_SETTING_KEY, JEV_PROBED_FOR_SETTING_KEY, JEV_MODEL_SETTING_KEY]) {
      await repository.setAccountSetting(accountId, key, "");
    }
    // A blank account row means "inherit" (account → global): blanking `enabled` too
    // would hand this account back to an instance-wide config that the worker keeps
    // using while the form says 未配置. 清除 means this account's prefilter is off.
    await repository.setAccountSetting(accountId, JEV_PREFILTER_ENABLED_SETTING_KEY, "0");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function setJevPrefilterEnabledAction(enabled: boolean): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId, JEV_PREFILTER_ENABLED_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    await repository.setAccountSetting(accountId, JEV_PREFILTER_ENABLED_SETTING_KEY, enabled ? "1" : "0");
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function testPushNotificationAction(
  settings: Record<string, string>,
): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { getAccountScopedSettings, getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    const { createPinnedEndpointFetch, validatePushChannelInput } = await import("../lib/llm-endpoint-guard");
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, getWorkflowRepository()))) return cinemaManagedFailure;
    const isOwner = await resolveCurrentIsOwner();
    const { sendPushNotifications } = await import("@media-track/workflow");

    // Per-account: read THIS account's saved push config (account → global), and
    // send through the same scoped source so the test matches real delivery.
    const repository = getAccountScopedSettings(accountId);
    const configFromDb: Record<string, string> = {};
    for (const key of ["bark", "serverchan", "wecom", "webhook"] as const) {
      const dbValue = await repository.getSetting(`push_${key}`);
      const formValue = settings[key]?.trim();
      const effective = (formValue || dbValue || "").trim();
      if (effective) {
        const check = await validatePushChannelInput(key, effective, { isOwner, strictDns: true });
        if (!check.ok) {
          return { success: false, message: check.message };
        }
      }
      configFromDb[key] = effective;
    }

    const pinnedFetch = createPinnedEndpointFetch({
      requireHttps: !isOwner,
      blockPrivateAndLoopback: !isOwner,
    });
    const fetchImpl = async (
      url: string,
      init: { method: string; headers?: Record<string, string>; body?: string },
    ) => {
      const response = await pinnedFetch(url, {
        method: init.method,
        ...(init.headers ? { headers: init.headers } : {}),
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(20_000),
      });
      return { ok: response.ok, status: response.status };
    };

    const sentTo = await sendPushNotifications({
      repository,
      notification: {
        id: "test_" + Date.now(),
        workflowRunId: "test",
        kind: "test",
        title: "📢 巡影 Mediary 测试通知",
        body: "如果你收到这条消息，说明推送渠道配置成功！",
        createdAt: new Date().toISOString(),
      },
      overrideConfig: configFromDb,
      fetchImpl,
    });

    return { success: true, sentTo };
  } catch (error) {
    return { success: false, message: `测试失败：${String(error)}` };
  }
}

// ── Agent memory (work detail page + Settings → AI 模型) ──────────────────────
// Writes use requireAuthenticatedAccountId (like unbindStorageAction): an anonymous
// remote caller resolves to the shared acct_unauthenticated sentinel, and must not be
// able to change memory state for it. The throw lands in each action's catch → a
// failed result, nothing written.
type MemoryAddressInput = import("../lib/agent-memory-server").MemoryAddress;

export async function setAgentMemoryEnabledAction(enabled: boolean): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const { AGENT_MEMORY_ENABLED_SETTING_KEY } = await import("../lib/agent-memory-server");
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    await repository.setAccountSetting(accountId, AGENT_MEMORY_ENABLED_SETTING_KEY, enabled ? "1" : "0");
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function deleteAgentMemoryAction(address: MemoryAddressInput, name: string): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const { deleteMemoryFromUi } = await import("../lib/agent-memory-server");
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;
    const result = await deleteMemoryFromUi(repository, accountId, address, name);
    return result.success ? { success: true } : { success: false, message: result.message };
  } catch (error) {
    return { success: false, message: `删除没成功：${String(error)}` };
  }
}

// ── User messages (work detail page) ─────────────────────────────────────────
// One sentence asking the agent to replace bad episodes, or a bad film. Same guards and
// result shape as the memory actions; the card refreshes the page itself afterwards, as
// the notes panel does. The work-level actions file under resolveMessageWork's work,
// the key the engine looks up — never a key derived from the page's storageId alone.
const MESSAGE_NOT_TRACKED = "这部作品没有在这块网盘上追踪";
const MESSAGE_ALREADY_TAKEN = "系统已经开始处理这条留言了";

interface MessageWorkInput {
  tmdbId: number;
  mediaType: "movie" | "tv";
  // The page's workspace drive (undefined = primary), as for requestSeasonAction.
  storageId: string | undefined;
}

/** The caller's work for this title on the page's drive (null when it is not tracked
 *  there), and the page's workspace scope. Throws for an unauthenticated caller (→ the
 *  action's catch). */
async function messageWorkFor(input: MessageWorkInput) {
  const { getActiveWorkspaceScope, getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  const { resolveMessageWorksWithStates } = await import("../lib/user-message-server");
  await requireAuthenticatedAccountId();
  const repo = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(input.storageId);
  const { works, states } = await resolveMessageWorksWithStates({ repo, scope, tmdbId: input.tmdbId, mediaType: input.mediaType });
  return { repo, scope, work: works[0] ?? null, works, states };
}

/** The message as it will be stored (body trimmed), checked before any lookup: the
 *  length limit applies to what is saved, and a bad message never costs a DB read.
 *  Null message = valid. */
async function checkMessageInput(input: { body: string; episodeTags: string[] }) {
  const { validateUserMessageInput } = await import("@media-track/workflow");
  // Whatever the client sent: only a string is trimmed, anything else goes to the validator as is.
  const body = typeof input.body === "string" ? input.body.trim() : input.body;
  return { body, message: validateUserMessageInput({ body, episodeTags: input.episodeTags }) };
}

export async function postUserMessageAction(
  input: MessageWorkInput & { body: string; episodeTags: string[] },
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const checked = await checkMessageInput(input);
    if (checked.message) return { success: false, message: checked.message };
    const { repo, scope, work, works, states } = await messageWorkFor(input);
    if (!work) return { success: false, message: MESSAGE_NOT_TRACKED };
    const { pickWorkForMessage } = await import("../lib/user-message-server");
    const targetWork = (await pickWorkForMessage({ repo, scope, works, states, episodeTags: input.episodeTags })) ?? work;
    await repo.createUserMessage({ ...targetWork, body: checked.body, episodeTags: input.episodeTags, now: new Date().toISOString() });
    return { success: true };
  } catch (error) {
    return { success: false, message: `留言没发出去：${String(error)}` };
  }
}

/** Only while the message waits; once a run holds it the store refuses. */
export async function editUserMessageAction(input: { id: string; body: string; episodeTags: string[] }): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const checked = await checkMessageInput(input);
    if (checked.message) return { success: false, message: checked.message };
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const edited = await getWorkflowRepository().editUserMessage({
      accountId,
      id: input.id,
      body: checked.body,
      episodeTags: input.episodeTags,
      now: new Date().toISOString(),
    });
    return edited ? { success: true } : { success: false, message: MESSAGE_ALREADY_TAKEN };
  } catch (error) {
    return { success: false, message: `修改没成功：${String(error)}` };
  }
}

export async function withdrawUserMessageAction(input: { id: string }): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const withdrawn = await getWorkflowRepository().withdrawUserMessage({ accountId, id: input.id, now: new Date().toISOString() });
    return withdrawn ? { success: true } : { success: false, message: MESSAGE_ALREADY_TAKEN };
  } catch (error) {
    return { success: false, message: `撤回没成功：${String(error)}` };
  }
}

/** What 「现在处理」 did. "queued": a replace run is queued for the work's waiting
 *  messages. "already_running": a run of this work is already queued or running — a
 *  queued replace run takes the messages along when it starts, otherwise they go right
 *  after the run in flight (the idle-queue scan), so the card says 「排队中 · 这次处理完
 *  接着处理」. "nothing_waiting": claimed or withdrawn since the page loaded. */
export type ProcessMessagesNowStatus = "queued" | "already_running" | "nothing_waiting";

/** 「现在处理」: the work's waiting messages skip the patrol. */
export async function processMessagesNowAction(
  input: MessageWorkInput,
): Promise<Omit<PushSettingsActionResult, "code"> & { status?: ProcessMessagesNowStatus; code?: DiscoveryEligibilityFailureCode }> {
  assertNotDemo();
  try {
    const { repo, work, works } = await messageWorkFor(input);
    if (!work) return { success: false, message: MESSAGE_NOT_TRACKED };
    const messageLists = await Promise.all(works.map((candidateWork) => repo.listUserMessages(candidateWork)));
    const worksWithPending = works.filter((_, index) =>
      messageLists[index]?.some((m) => m.status === "pending"),
    );
    if (worksWithPending.length === 0) return { success: true, status: "nothing_waiting" };
    const { acquireLlmPreflightError, buildReplacementDiscoveryGuard, queueReplaceForWork } = await import("../lib/workflow-runtime");
    const { isMediarySyncEnabled, isMediarySyncQuarantined } = await import("../lib/sync");
    if (await isMediarySyncQuarantined(work.accountId, repo)) return { success: false, message: QUARANTINED_ACQUISITION_MESSAGE };
    if (!await isMediarySyncEnabled(work.accountId, repo)) {
      const storages = await repo.listConnectedStorages(work.accountId);
      for (const candidateWork of worksWithPending) {
        const drive = storages.find((s) => s.id === candidateWork.drive);
        if (drive?.status === "frozen") return { success: false, message: "这块网盘登录已失效，重新绑定后再处理" };
      }
      const check = buildReplacementDiscoveryGuard(repo);
      for (const candidateWork of worksWithPending) {
        const eligible = await check(candidateWork);
        if (!eligible.allowed) return { success: false, message: eligible.message, ...(eligible.code ? { code: eligible.code } : {}) };
      }
      const preflight = await acquireLlmPreflightError({ settings: (await import("../lib/workflow-runtime")).getAccountScopedSettings(work.accountId, repo) });
      if (preflight) return { success: false, message: preflight };
    }
    const nowIso = new Date().toISOString();
    const markedCounts = await Promise.all(
      worksWithPending.map((candidateWork) => repo.markUserMessagesUrgent({ ...candidateWork, now: nowIso })),
    );
    const targetWorks = worksWithPending.filter((_, index) => (markedCounts[index] ?? 0) > 0);
    if (targetWorks.length === 0) {
      return { success: true, status: "nothing_waiting" };
    }
    const results = await Promise.all(
      targetWorks.map((targetWork) => queueReplaceForWork(repo, targetWork)),
    );
    const remote = results.find(isRemoteAcquisitionReceipt);
    if (remote) return { success: true, status: "already_running", message: describeAcquisitionReceipt(remote) };
    if (results.every((r) => r.status !== "queued" && r.status !== "already_running")) {
      const blocked = results.find((r) => r.status === "unsupported");
      if (blocked) return { success: false, message: blocked.message };
    }
    if (results.every((r) => r.status === "not_tracked")) {
      return { success: false, message: MESSAGE_NOT_TRACKED };
    }
    const status = results.some((r) => r.status === "queued") ? "queued" : "already_running";
    return { success: true, status };
  } catch (error) {
    return { success: false, message: `没能开始处理：${String(error)}` };
  }
}

/** 「不换了」: these episodes stay as they are; the patrol stops looking for them. Saved at
 *  once — the card's 撤销 calls restoreEpisodesToPendingAction. Refused while a replace run
 *  of the work is processing, as the card's button is — checked again here, since the page
 *  may not have seen the run start. */
export async function keepEpisodesAsIsAction(
  input: MessageWorkInput & { episodes: string[] },
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { USER_MESSAGE_LIMITS } = await import("@media-track/workflow");
    const { repo, scope, work, works } = await messageWorkFor(input);
    if (!work) return { success: false, message: MESSAGE_NOT_TRACKED };
    const { episodes } = input;
    if (!Array.isArray(episodes) || episodes.length > USER_MESSAGE_LIMITS.tagsMax || episodes.some((e) => typeof e !== "string")) {
      return { success: false, message: "集数不对" };
    }
    const { keepMustWait } = await import("../lib/user-message-server");
    if (await keepMustWait({ repo, scope, work, works })) {
      const { KEEP_BUSY_HINT } = await import("../lib/user-message-state");
      return { success: false, message: KEEP_BUSY_HINT };
    }
    await Promise.all(works.map((w) => repo.removePendingReplacements({ ...w, episodes })));
    return { success: true };
  } catch (error) {
    return { success: false, message: `没能保存：${String(error)}` };
  }
}

/** A 待换 row as the card got it (loadMessageThread): what 撤销 puts back. */
export interface PendingEpisodeInput {
  episode: string;
  messageId: string;
  requestedAt: string;
}

/** 撤销 after 「不换了」: the 待换 rows go back exactly as they were (the message that asked,
 *  and when), so the patrol looks for these episodes again. A row that is somehow still
 *  there is left alone. Only rows this work's own 待换 could have held are taken — its own
 *  messages, its own episodes, no future time — and one that is not refuses the whole call. */
export async function restoreEpisodesToPendingAction(
  input: MessageWorkInput & { episodes: PendingEpisodeInput[] },
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { USER_MESSAGE_LIMITS } = await import("@media-track/workflow");
    const { parsePendingRows, pendingRowsFitWork } = await import("../lib/user-message-server");
    const rows = parsePendingRows(input.episodes, input.mediaType, USER_MESSAGE_LIMITS.tagsMax);
    if (!rows) return { success: false, message: "集数不对" };
    const { repo, scope, work, works, states } = await messageWorkFor(input);
    if (!work) return { success: false, message: MESSAGE_NOT_TRACKED };
    const workByMessageId = new Map<string, typeof work>();
    if (!(await pendingRowsFitWork({ repo, scope, work, works, states, workByMessageId, mediaType: input.mediaType, rows, now: new Date() }))) {
      return { success: false, message: "要恢复的集对不上这部作品" };
    }
    // addPendingReplacements takes one message and one time per call.
    const groups = new Map<string, { targetWork: typeof work; messageId: string; requestedAt: string; episodes: string[] }>();
    for (const row of rows) {
      const targetWork = workByMessageId.get(row.messageId) ?? work;
      const key = `${targetWork.drive} ${row.messageId} ${row.requestedAt}`;
      const group = groups.get(key) ?? { targetWork, messageId: row.messageId, requestedAt: row.requestedAt, episodes: [] };
      group.episodes.push(row.episode);
      groups.set(key, group);
    }
    await Promise.all(
      [...groups.values()].map((group) =>
        repo.addPendingReplacements({
          ...group.targetWork,
          episodes: group.episodes,
          messageId: group.messageId,
          now: group.requestedAt,
        }),
      ),
    );
    return { success: true };
  } catch (error) {
    return { success: false, message: `没能撤销：${String(error)}` };
  }
}

export interface MediaServerFormInput {
  embyUrl?: string;
  embyApiKey?: string;
  jellyfinUrl?: string;
  jellyfinApiKey?: string;
  plexUrl?: string;
  plexToken?: string;
  webhookUrl?: string;
  delaySeconds?: number;
}

export async function saveMediaServerSettingsAction(
  input: MediaServerFormInput,
): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "请先登录后再配置媒体服务器刷新。" };
    }
    const {
      MEDIA_SERVER_SETTING_KEYS,
      MAX_MEDIA_SERVER_DELAY_SECONDS,
      parseMediaServerDelaySeconds,
      validateMediaServerUrl,
    } = await import("@media-track/workflow");
    const { sameLlmOrigin } = await import("../lib/llm-endpoint-guard");
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;

    const urlEntries: Array<[string | undefined, string, string, boolean]> = [
      [input.embyUrl, MEDIA_SERVER_SETTING_KEYS.embyUrl, "Emby 地址", false],
      [input.jellyfinUrl, MEDIA_SERVER_SETTING_KEYS.jellyfinUrl, "Jellyfin 地址", false],
      [input.plexUrl, MEDIA_SERVER_SETTING_KEYS.plexUrl, "Plex 地址", false],
    ];
    const normalizedUrls: Array<[string, string]> = [];
    for (const [raw, settingKey, label, allowQuery] of urlEntries) {
      if (raw === undefined) continue;
      const trimmed = raw.trim();
      if (!trimmed) {
        normalizedUrls.push([settingKey, ""]);
        continue;
      }
      const checked = validateMediaServerUrl(trimmed, { allowQuery });
      if (!checked.ok) {
        return { success: false, message: `${label}：${checked.message}` };
      }
      normalizedUrls.push([settingKey, checked.url]);
    }

    const typedWebhook = input.webhookUrl?.trim();
    if (typedWebhook) {
      const checked = validateMediaServerUrl(typedWebhook, { allowQuery: true });
      if (!checked.ok) {
        return { success: false, message: `入库 Webhook：${checked.message}` };
      }
    }

    const [prevEmbyUrl, prevJellyfinUrl, prevPlexUrl] = await Promise.all([
      repository.getAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.embyUrl),
      repository.getAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.jellyfinUrl),
      repository.getAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.plexUrl),
    ]);

    // Check completeness & prevent cross-origin credential forwarding when a server URL origin
    // changes without a freshly supplied secret.
    const checkPair = async (
      nextUrl: string | undefined,
      prevUrl: string | null,
      typedSecret: string | undefined,
      secretKey: string,
      serverLabel: string,
    ): Promise<string | null> => {
      if (nextUrl === undefined) return null;
      const cleanUrl = nextUrl.trim();
      if (!cleanUrl) return null;
      if (typedSecret?.trim()) return null;
      const cleanPrev = prevUrl?.trim() ?? "";
      if (cleanPrev && !sameLlmOrigin(cleanUrl, cleanPrev)) {
        return `${serverLabel} 更换地址后需要重新填写密钥 / Token（不会沿用旧地址密钥）`;
      }
      const existingSecret = (await repository.getAccountSetting(accountId, secretKey))?.trim();
      if (!existingSecret) {
        return `${serverLabel} 需要同时填写密钥 / Token`;
      }
      return null;
    };

    const pairError =
      (await checkPair(input.embyUrl, prevEmbyUrl, input.embyApiKey, MEDIA_SERVER_SETTING_KEYS.embyApiKey, "Emby")) ??
      (await checkPair(
        input.jellyfinUrl,
        prevJellyfinUrl,
        input.jellyfinApiKey,
        MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey,
        "Jellyfin",
      )) ??
      (await checkPair(input.plexUrl, prevPlexUrl, input.plexToken, MEDIA_SERVER_SETTING_KEYS.plexToken, "Plex"));
    if (pairError) {
      return { success: false, message: pairError };
    }

    if (
      input.delaySeconds !== undefined &&
      (!Number.isFinite(input.delaySeconds) ||
        input.delaySeconds < 0 ||
        input.delaySeconds > MAX_MEDIA_SERVER_DELAY_SECONDS)
    ) {
      return { success: false, message: `刷新延迟需在 0 到 ${MAX_MEDIA_SERVER_DELAY_SECONDS} 秒之间` };
    }

    // Clear stale secrets BEFORE writing a cleared or cross-origin URL so a concurrent read
    // or mid-write failure can never send the previous host's key/token to a new origin.
    const secretTransitions: Array<[string | undefined, string | null, string | undefined, string]> = [
      [input.embyUrl, prevEmbyUrl, input.embyApiKey, MEDIA_SERVER_SETTING_KEYS.embyApiKey],
      [input.jellyfinUrl, prevJellyfinUrl, input.jellyfinApiKey, MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey],
      [input.plexUrl, prevPlexUrl, input.plexToken, MEDIA_SERVER_SETTING_KEYS.plexToken],
    ];
    for (const [nextUrl, prevUrl, , secretKey] of secretTransitions) {
      if (nextUrl === undefined) continue;
      const cleanNext = nextUrl.trim();
      const cleanPrev = prevUrl?.trim() ?? "";
      if (!cleanNext || (cleanPrev && !sameLlmOrigin(cleanNext, cleanPrev))) {
        await repository.setAccountSetting(accountId, secretKey, "");
      }
    }

    for (const [settingKey, val] of normalizedUrls) {
      await repository.setAccountSetting(accountId, settingKey, val);
    }
    if (input.embyUrl === undefined || input.embyUrl.trim()) {
      if (input.embyApiKey?.trim()) {
        await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.embyApiKey, input.embyApiKey.trim());
      }
    }
    if (input.jellyfinUrl === undefined || input.jellyfinUrl.trim()) {
      if (input.jellyfinApiKey?.trim()) {
        await repository.setAccountSetting(
          accountId,
          MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey,
          input.jellyfinApiKey.trim(),
        );
      }
    }
    if (input.plexUrl === undefined || input.plexUrl.trim()) {
      if (input.plexToken?.trim()) {
        await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.plexToken, input.plexToken.trim());
      }
    }
    if (typedWebhook) {
      const checked = validateMediaServerUrl(typedWebhook, { allowQuery: true });
      if (checked.ok) {
        await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.webhookUrl, checked.url);
      }
    }
    if (input.delaySeconds !== undefined) {
      const sec = parseMediaServerDelaySeconds(String(input.delaySeconds));
      await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.delaySeconds, String(sec));
    }

    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearMediaServerChannelAction(
  channel: string,
): Promise<PushSettingsActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "请先登录后再配置媒体服务器刷新。" };
    }
    const { MEDIA_SERVER_CHANNEL_KEYS, MEDIA_SERVER_SETTING_KEYS } = await import("@media-track/workflow");
    if (!(MEDIA_SERVER_CHANNEL_KEYS as readonly string[]).includes(channel)) {
      return { success: false, message: "未知的媒体服务器类型" };
    }
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, repository))) return cinemaManagedFailure;

    if (channel === "emby") {
      await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.embyUrl, "");
      await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.embyApiKey, "");
    } else if (channel === "jellyfin") {
      await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.jellyfinUrl, "");
      await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey, "");
    } else if (channel === "plex") {
      await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.plexUrl, "");
      await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.plexToken, "");
    } else if (channel === "webhook") {
      await repository.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.webhookUrl, "");
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function testMediaServerRefreshAction(
  draft?: MediaServerFormInput,
): Promise<PushSettingsActionResult & { refreshed?: string[] }> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "请先登录后再测试媒体服务器刷新。" };
    }
    const { MEDIA_SERVER_SETTING_KEYS, refreshConfiguredMediaServers } = await import("@media-track/workflow");
    const { sameLlmOrigin } = await import("../lib/llm-endpoint-guard");
    const { getAccountScopedSettings, getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, getWorkflowRepository()))) return cinemaManagedFailure;
    const scoped = getAccountScopedSettings(accountId);
    if (draft) {
      const checks: Array<{
        label: string;
        draftUrl: string | undefined;
        draftSecret: string | undefined;
        urlSettingKey: string;
        envUrlKey: string;
      }> = [
        {
          label: "Emby",
          draftUrl: draft.embyUrl,
          draftSecret: draft.embyApiKey,
          urlSettingKey: MEDIA_SERVER_SETTING_KEYS.embyUrl,
          envUrlKey: "MEDIA_TRACK_EMBY_URL",
        },
        {
          label: "Jellyfin",
          draftUrl: draft.jellyfinUrl,
          draftSecret: draft.jellyfinApiKey,
          urlSettingKey: MEDIA_SERVER_SETTING_KEYS.jellyfinUrl,
          envUrlKey: "MEDIA_TRACK_JELLYFIN_URL",
        },
        {
          label: "Plex",
          draftUrl: draft.plexUrl,
          draftSecret: draft.plexToken,
          urlSettingKey: MEDIA_SERVER_SETTING_KEYS.plexUrl,
          envUrlKey: "MEDIA_TRACK_PLEX_URL",
        },
      ];
      for (const item of checks) {
        const nextUrl = item.draftUrl?.trim();
        if (!nextUrl || item.draftSecret?.trim()) continue;
        const savedUrl =
          (await scoped.getSetting(item.urlSettingKey))?.trim() ||
          process.env[item.envUrlKey]?.trim() ||
          "";
        if (!savedUrl || !sameLlmOrigin(nextUrl, savedUrl)) {
          return {
            success: false,
            message: `${item.label} 更换地址后需要重新填写密钥 / Token 再测试（不会将旧地址密钥发往新主机）`,
          };
        }
      }
    }
    const summary = await refreshConfiguredMediaServers({
      repository: scoped,
      items: [{ titleName: "巡影测试入库刷新", mediaType: "movie", year: 2026 }],
      test: true,
      delayMs: 0,
      ...(draft ? { overrides: draft } : {}),
    });
    if (summary.refreshed.length === 0 && summary.failures.length === 0) {
      return { success: false, message: "尚未配置任何媒体服务器或入库 Webhook" };
    }
    if (summary.failures.length > 0) {
      const detail = summary.failures.map((f) => `${f.server}（${f.error}）`).join("；");
      return {
        success: false,
        message: `刷新失败：${detail}`,
        ...(summary.refreshed.length > 0 ? { refreshed: summary.refreshed } : {}),
      };
    }
    return { success: true, refreshed: summary.refreshed };
  } catch (error) {
    return { success: false, message: `测试失败：${String(error)}` };
  }
}

export interface VirtualEmbyActionResult {
  ok: boolean;
  token?: string;
  message?: string;
}

/** Enable or disable the built-in Virtual Emby server (owner-only instance switch). */
export async function setVirtualEmbyEnabledAction(enabled: boolean): Promise<VirtualEmbyActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  if (resolveIsDesktop()) return { ok: false, message: "桌面端使用本机播放器。" };
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { ok: false, message: "请先登录后再开关私人影院直连服务。" };
    }
    const {
      ensureVirtualEmbyServerId,
      ensureVirtualEmbyToken,
      setVirtualEmbyEnabled,
    } = await import("@media-track/workflow");
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    let token: string | undefined;
    if (enabled) {
      // Provision serverId + token BEFORE publishing the enabled switch so /emby
      // never turns on while prerequisites failed to persist.
      await ensureVirtualEmbyServerId(repository);
      token = await ensureVirtualEmbyToken(repository, accountId);
    }
    await setVirtualEmbyEnabled(repository, enabled);
    revalidatePath("/settings");
    revalidatePath("/show/[tmdbId]", "page");
    return { ok: true, ...(token ? { token } : {}) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Regenerate the current account's Virtual Emby token (immediately revokes prior tokens). */
export async function regenerateVirtualEmbyTokenAction(): Promise<VirtualEmbyActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  if (resolveIsDesktop()) return { ok: false, message: "桌面端使用本机播放器。" };
  try {
    const { regenerateVirtualEmbyToken } = await import("@media-track/workflow");
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    const token = await regenerateVirtualEmbyToken(repository, accountId);
    revalidatePath("/settings");
    revalidatePath("/show/[tmdbId]", "page");
    return { ok: true, token };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export interface VirtualEmbyBackfillActionResult {
  ok: boolean;
  snapshot?: import("../lib/virtual-emby-backfill-runner").VirtualEmbyBackfillJobSnapshot;
  message?: string;
}

/** Start asynchronous historical library indexing (`storageDirectoryId` -> `episode_copies`)
 *  for the current account so pre-existing media appears in Virtual Emby (owner-only). */
export async function startVirtualEmbyBackfillAction(): Promise<VirtualEmbyBackfillActionResult> {
  await assertHostSettingsAccess();
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { ok: false, message: "请先登录后再校准片库。" };
    }
    const { after } = await import("next/server");
    const { requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const { startVirtualEmbyBackfill } = await import("../lib/virtual-emby-backfill-runner");
    const accountId = await requireAuthenticatedAccountId();
    if (!await canManageCinema(accountId)) return { ok: false, message: CINEMA_MANAGED_MESSAGE };
    const snapshot = await startVirtualEmbyBackfill(accountId, {
      schedule: (task) => after(() => task),
    });
    return { ok: true, snapshot };
  } catch {
    return { ok: false, message: "暂时无法校准片库，请稍后重试。" };
  }
}

/** Poll live status of the current account's historical Virtual Emby library backfill job. */
export async function getVirtualEmbyBackfillStatusAction(): Promise<VirtualEmbyBackfillActionResult> {
  await assertHostSettingsAccess();
  try {
    const { requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const { getVirtualEmbyBackfillStatus } = await import("../lib/virtual-emby-backfill-runner");
    const accountId = await requireAuthenticatedAccountId();
    if (!await canManageCinema(accountId)) return { ok: false, message: CINEMA_MANAGED_MESSAGE };
    const snapshot = await getVirtualEmbyBackfillStatus(accountId);
    if (snapshot.status === "completed") {
      revalidatePath("/settings");
      revalidatePath("/show/[tmdbId]", "page");
    }
    return { ok: true, snapshot };
  } catch {
    return { ok: false, message: "暂时无法校准片库，请稍后重试。" };
  }
}
