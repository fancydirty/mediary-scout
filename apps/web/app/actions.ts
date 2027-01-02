"use server";

import type { ModelCenterChange, ModelCenterView } from "../lib/llm-providers";
import { DESKTOP_AUTOPLAY_KEY, resolveIsDesktop } from "../lib/playback-mode";
import { revalidatePath } from "next/cache";
import { queueCandidateSeries, queueCandidateTracking, reserveCandidate } from "../lib/workflow-runtime";
import { driveLoginMessage, resolveSettingsDriveId, settingsDriveId } from "../lib/settings-drive";
import { assertNotDemo } from "../lib/demo-mode";
import { addOrUpdateConnector, connectorResultForUi, saveJsonSource, type JsonSourceInstall, removeConnector, reprobeConnector, setConnectorEnabled } from "../lib/connector-registry";
import type { ManualPatrolResponse } from "../lib/manual-patrol";
import type { CandidateTrackingRequestResult, DiscoveryEligibilityFailureCode } from "../lib/workflow-runtime";
import { PUSH_CHANNEL_KEYS, type PushChannelKey } from "@media-track/workflow";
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

/** On-demand editor data. Opening the sheet never probes, installs or acquires. */
export async function getSourceEditorAction(kind: "connector" | "prowlarr" | "agent", scope: string) {
  return connectorActionForOwner(async (repo, accountId) => {
    const { cueMemoryScope } = await import("../lib/cue/memory-scope");
    if (scope !== cueMemoryScope(repo, accountId)) return { ok: false, message: "影院已切换，请重新打开设置。" } as const;
    if (kind === "connector") {
      const { listConnectorsForUi, installedCapabilities } = await import("../lib/connector-registry");
      const connectors = (await listConnectorsForUi(repo, accountId)).map(item => ({
        ...item, manifest: { ...item.manifest, capabilities: installedCapabilities(item) },
      }));
      return { ok: true, kind, connectors } as const;
    }
    if (kind === "agent") {
      const { sourceAgentOrigin } = await import("../lib/remote-identity");
      const { headers } = await import("next/headers");
      return { ok: true, kind, agentOrigin: sourceAgentOrigin(await headers()) } as const;
    }
    if (kind !== "prowlarr") return { ok: false, message: "未知片源。" } as const;
    const { getAccountScopedSettings, getProwlarrConfig } = await import("../lib/workflow-runtime");
    const settings = getAccountScopedSettings(accountId, repo);
    const [stored, effective] = await Promise.all([getProwlarrConfig(settings, {} as NodeJS.ProcessEnv), getProwlarrConfig(settings)]);
    return { ok: true, kind, baseURL: stored.baseURL ?? "", apiKeySet: !!stored.apiKey, configured: !!(effective.baseURL && effective.apiKey) } as const;
  }, "preview");
}

export async function addConnectorAction(input: import("../lib/connector-registry").ServiceInput) {
  return connectorActionForOwner((repo, accountId) => addOrUpdateConnector(repo, accountId, input).then(connectorResultForUi));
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
  return connectorActionForOwner((repo, accountId) => setConnectorEnabled(repo, accountId, input.connectorId, input.enabled).then(connectorResultForUi));
}

export async function reprobeConnectorAction(connectorId: string) {
  return connectorActionForOwner((repo, accountId) => reprobeConnector(repo, accountId, connectorId).then(connectorResultForUi));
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
  assertNotDemo();
  const { testConnection, getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  const accountId = await requireAuthenticatedAccountId();
  const repo = getWorkflowRepository();
  const target = await resolveSettingsDriveId(repo, accountId, storageId);
  if (!target || !(await canRefreshCinemaDrive(accountId, target, repo))) {
    return { ok: false, status: "frozen", message: CINEMA_MANAGED_MESSAGE };
  }
  const result = await testConnection(accountId, target);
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
  const target = await resolveSettingsDriveId(repository, accountId, storageId);
  if (!target) return { ok: false, message: "未找到该网盘。" };
  const result = await repository.tryUnbindConnectedStorage(accountId, target);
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

/** Resolve an old #drive-cs_… bookmark without putting the physical ID in RSC props. */
export async function settingsDriveAnchorAction(legacy: string) {
  assertNotDemo();
  const { requireAuthenticatedAccountId, getWorkflowRepository } = await import("../lib/workflow-runtime");
  const repo = getWorkflowRepository(), accountId = await requireAuthenticatedAccountId();
  if (!await canManageCinema(accountId, repo)) return null;
  const row = (await repo.listConnectedStorages(accountId)).find(d => d.id === legacy);
  return row ? settingsDriveId(row.id, row.providerUid) : null;
}

async function connectDrive(label: string, bind: () => Promise<unknown>): Promise<ConnectQuarkActionResult> {
  assertNotDemo();
  try {
    await bind();
    revalidatePath("/settings");
    return { ok: true, message: label + "已连接。" };
  } catch (error) {
    return { ok: false, message: driveLoginMessage(error) };
  }
}

export async function connectQuarkAction(cookie: string, expected?: string) {
  return connectDrive("夸克网盘", async () => (await import("../lib/workflow-runtime")).connectQuarkCookie(cookie, expected));
}

export async function connectUcAction(cookie: string, expected?: string) {
  return connectDrive("UC 网盘", async () => (await import("../lib/workflow-runtime")).connectUcCookie(cookie, expected));
}

export async function connectGuangYaAction(accessToken: string, refreshToken: string, expected?: string) {
  return connectDrive("光鸭云盘", async () => (await import("../lib/workflow-runtime")).connectGuangYa(accessToken, refreshToken, expected));
}

export async function connectTianyiSsonAction(sson: string, expected?: string) {
  return connectDrive("天翼云盘", async () => (await import("../lib/workflow-runtime")).connectTianyiSson(sson, expected));
}

export async function connectPan123TokenAction(token: string, expected?: string) {
  return connectDrive("123 网盘", async () => (await import("../lib/workflow-runtime")).connectPan123Token(token, expected));
}

export interface RequestTrackingActionResult {
  queueLabel?: string;
  status:
    | "requested"
    | "restored"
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

type CopyTarget = { tmdbId: number; mediaType: "movie" | "tv" | "anime"; seasonNumber?: number; viewScope?: string | undefined };

async function checkedCopyTarget(input: CopyTarget) {
  const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  const { managedFor, mediaDenial } = await import("../lib/sync/v2-access");
  const accountId = await requireAuthenticatedAccountId();
  const repo = getWorkflowRepository();
  if (!input || !Number.isSafeInteger(input.tmdbId) || input.tmdbId < 1 || !["movie", "tv", "anime"].includes(input.mediaType) ||
      (input.seasonNumber !== undefined && (input.mediaType === "movie" || !Number.isSafeInteger(input.seasonNumber) || input.seasonNumber < 0)) ||
      await mediaDenial(repo)) return null;
  const service = managedFor(repo);
  if ((service?.attached || input.viewScope) && input.viewScope !== service?.mediaScope) return null;
  return { accountId, repo, target: { tmdbId: input.tmdbId, mediaType: input.mediaType,
    ...(input.seasonNumber !== undefined && { seasonNumber: input.seasonNumber }) } };
}

export async function requestCopyRepairAction(input: CopyTarget): Promise<RequestTrackingActionResult> {
  assertNotDemo();
  const checked = await checkedCopyTarget(input);
  if (!checked) return { status: "unsupported", message: "影院已切换，请重新打开详情。" };
  const { repairTrackedTitle } = await import("../lib/workflow-runtime");
  const result = await repairTrackedTitle(checked.accountId, checked.target);
  if (isRemoteAcquisitionReceipt(result) || result.status === "unsupported") return trackingReceipt(result)!;
  if (result.status === "not_tracked") return { status: "unsupported", message: "片库记录已变化，请刷新后再试。" };
  if (result.status === "already_completed") return { status: "restored", message: "已有可播版本，无需重复获取。" };
  if (result.status === "already_running") return { status: "active_workflow", message: "主机正在处理这部作品。" };
  revalidatePath("/");
  return { status: "requested", message: "已加入补齐队列，入库后会通知您。" };
}

export async function recheckTitleFilesAction(input: CopyTarget) {
  assertNotDemo();
  const checked = await checkedCopyTarget(input);
  if (!checked) return { message: "影院已切换，请重新打开详情。" };
  const { recheckTitleFiles } = await import("../lib/sync/copy-checks");
  const result = await recheckTitleFiles(checked.repo, checked.accountId, checked.target);
  if (result.changed) revalidatePath("/");
  return { message: result.message };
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
  await (await import("../lib/workflow-runtime")).requireAuthenticatedAccountId();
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
  viewScope?: string | undefined;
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
  const { requireAuthenticatedAccountId, untrackTrackedTitle, getWorkflowRepository } = await import("../lib/workflow-runtime");
  const { formatUntrackMessage } = await import("../lib/untrack-summary");
  const account = await requireAuthenticatedAccountId();
  const repo = getWorkflowRepository();
  const { managedFor } = await import("../lib/sync/v2-access");
  const service = managedFor(repo);
  if ((service?.attached || input.viewScope) && input.viewScope !== service?.mediaScope)
    return { status: "not_found", message: "影院已切换，请重新打开详情。" };
  if (!await canManageCinema(account, repo)) return { status: "not_found", message: CINEMA_MANAGED_MESSAGE };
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
  results?: import("@media-track/workflow").PushDelivery[];
}

type PushKey = PushChannelKey;

async function pushAccess() {
  const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
  const accountId = await requireAuthenticatedAccountId();
  const repo = getWorkflowRepository();
  if (!await canManageCinema(accountId, repo)) return cinemaManagedFailure;
  const { headers } = await import("next/headers");
  const { isSameOriginMutation } = await import("../lib/subtitle-api-auth");
  if (!await resolveCurrentIsOwner() || !isSameOriginMutation({ headers: await headers() })) {
    return { success: false, message: "请在已登录的影院页面中操作。" } as const;
  }
  return { success: true as const, repo, accountId };
}

export async function savePushSettingsAction(settings: Record<string, string>): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const access = await pushAccess();
    if (!access.success) return access;
    const { validatePushChannelInput } = await import("../lib/llm-endpoint-guard");
    const entries: { key: string; value: string }[] = [];
    for (const key of PUSH_CHANNEL_KEYS) {
      const value = settings[key]?.trim();
      if (!value) continue;
      const check = await validatePushChannelInput(key, value, { isOwner: true, strictDns: false });
      if (!check.ok) return { success: false, message: check.message };
      entries.push({ key: "push_" + key, value });
    }
    if (!entries.length) return { success: true };
    if (!access.repo.setAccountSettingsBatch) return { success: false, message: "无法保存通知设置。" };
    await access.repo.setAccountSettingsBatch(access.accountId, entries);
    return { success: true };
  } catch {
    return { success: false, message: "未能保存通知设置，原配置已保留。" };
  }
}

export async function clearPushChannelAction(key: string): Promise<PushSettingsActionResult> {
  assertNotDemo();
  if (!(PUSH_CHANNEL_KEYS as readonly string[]).includes(key)) return { success: false, message: "未知的推送渠道。" };
  try {
    const access = await pushAccess();
    if (!access.success) return access;
    await access.repo.setAccountSetting(access.accountId, "push_" + key, "");
    return { success: true };
  } catch {
    return { success: false, message: "未能清除，原配置已保留。" };
  }
}

export async function beginStandaloneCinemaAction(
  options?: { telemetryOptIn?: boolean },
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  const { requireAuthenticatedAccountId, getWorkflowRepository } = await import("../lib/workflow-runtime");
  const { CINEMA_STARTED_KEY, shouldOfferCinemaSetup } = await import("../lib/cinema-start");
  const accountId = await requireAuthenticatedAccountId();
  const repo = getWorkflowRepository();
  if (!await shouldOfferCinemaSetup(repo, accountId)) return { success: false, message: "本机设置已更改，请重新打开片库。" };
  await repo.setAccountSetting(accountId, CINEMA_STARTED_KEY, "1");
  if (options?.telemetryOptIn === true) {
    const { enableTelemetryOptIn } = await import("../lib/diagnostics/pulse");
    await enableTelemetryOptIn(repo);
  }
  revalidatePath("/");
  return { success: true };
}

export async function saveDesktopAutoplayAction(enabled: boolean): Promise<PushSettingsActionResult> {
  assertNotDemo();
  if (!resolveIsDesktop() || typeof enabled !== "boolean") return { success: false, message: "仅支持在本机修改。" };
  const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  await requireAuthenticatedAccountId();
  await getWorkflowRepository().setSetting(DESKTOP_AUTOPLAY_KEY, enabled ? "1" : "0");
  revalidatePath("/settings");
  return { success: true };
}

interface PatrolSaveResult extends PushSettingsActionResult { revision?: string; conflict?: boolean }

async function writePatrolSetting(repo: import("@media-track/workflow").WorkflowRepository,
  key: string, value: string, expected: string | null | undefined): Promise<PatrolSaveResult> {
  const revision = crypto.randomUUID();
  try {
    if (expected === undefined) {
      await repo.setSetting(key, value);
      return { success: true };
    }
    await repo.setSetting(key, value, { expected, revision });
    return { success: true, revision };
  } catch (error) {
    if (error instanceof Error && error.message === "setting_conflict") {
      return { success: false, conflict: true, message: "设置已在别处更新，已保留新设置。请重新确认。" };
    }
    return { success: false, message: "未能保存，原设置已保留。" };
  }
}

export async function saveDailySweepTimesAction(times: string[], expected?: string | null): Promise<PatrolSaveResult> {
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
  if (clean.length !== trimmed.length) return { success: false, message: "请勿重复添加同一时刻。" };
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
    return writePatrolSetting(repository, DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify(clean), expected);
  } catch {
    return { success: false, message: "无法保存，请刷新后重试。" };
  }
}

export async function savePatrolConcurrencyAction(value: number, expected?: string | null): Promise<PatrolSaveResult> {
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
    return writePatrolSetting(repository, PATROL_CONCURRENCY_SETTING_KEY, String(value), expected);
  } catch {
    return { success: false, message: "无法保存，请刷新后重试。" };
  }
}

/** Legacy caller: acknowledge the background sweep without waiting for its results. */
export async function runPatrolNowAction(): Promise<ManualPatrolResponse> {
  assertNotDemo();
  const { requestManualPatrol } = await import("../lib/manual-patrol");
  return (await requestManualPatrol()).body;
}

export async function savePreferredLanguageAction(
  language: string,
): Promise<PushSettingsActionResult> {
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

export async function updateModelCenterAction(input: ModelCenterChange): Promise<
  { success: true; center: ModelCenterView } | { success: false; message: string; conflict?: boolean }
> {
  assertNotDemo();
  const { ModelCenterError, conflict } = await import("../lib/llm-vault");
  try {
    const { getAccountScopedSettings, getWorkflowRepository, requireAuthenticatedAccountId, withInheritedModel } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repo = getWorkflowRepository();
    if (!await canManageCinema(accountId, repo)) return cinemaManagedFailure;
    const { updateModelCenter } = await import("../lib/llm-model-center");
    const center = await updateModelCenter(repo, accountId, input);
    return { success: true, center: await withInheritedModel(center, getAccountScopedSettings(accountId, repo)) };
  } catch (error) {
    return { success: false, message: error instanceof ModelCenterError ? error.message : "模型配置保存失败，请稍后重试。",
      conflict: error instanceof ModelCenterError && error.message === conflict };
  }
}

export async function saveLlmConfigAction(input: {
  baseURL: string;
  modelId: string;
  apiKey: string;
  expectedRevision?: number;
  clearApiKey?: boolean;
  keylessKilo?: boolean;
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  const { ModelCenterError } = await import("../lib/llm-vault");
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repo = getWorkflowRepository();
    if (!await canManageCinema(accountId, repo)) return cinemaManagedFailure;
    const { writeLlmConfig } = await import("../lib/llm-legacy");
    const result = await writeLlmConfig(repo, accountId, input, "form");
    return { success: true, ...("message" in result && result.message ? { message: result.message } : {}) };
  } catch (error) {
    return { success: false, message: error instanceof ModelCenterError ? error.message : "保存失败，请稍后重试。" };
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

/** Old clients also switch a pointer. No credentials are re-bound to Kilo. */
export async function restoreFreeLlmAction(expectedRevision?: number): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const repo = getWorkflowRepository();
    if (!await canManageCinema(accountId, repo)) return cinemaManagedFailure;
    const { writeLlmConfig } = await import("../lib/llm-legacy");
    await writeLlmConfig(repo, accountId, expectedRevision === undefined ? {} : { expectedRevision }, "free");
    return { success: true };
  } catch {
    console.error("[restore-free-llm-action] failed");
    return { success: false, message: "换回失败，请稍后重试" };
  }
}

export async function saveTmdbApiKeyAction(apiKey: string): Promise<PushSettingsActionResult> {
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
  } catch {
    return { success: false, message: "保存失败，请稍后重试。" };
  }
}

export async function clearTmdbApiKeyAction(): Promise<PushSettingsActionResult> {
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
  } catch {
    return { success: false, message: "清除失败，请稍后重试。" };
  }
}

export async function saveAssrtTokenAction(token: string): Promise<PushSettingsActionResult> {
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
  } catch {
    return { success: false, message: "保存失败，请稍后重试。" };
  }
}

export async function clearAssrtTokenAction(): Promise<PushSettingsActionResult> {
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
  } catch {
    return { success: false, message: "清除失败，请稍后重试。" };
  }
}

export async function saveSubdlApiKeyAction(apiKey: string): Promise<PushSettingsActionResult> {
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
  } catch {
    return { success: false, message: "保存失败，请稍后重试。" };
  }
}

export async function clearSubdlApiKeyAction(): Promise<PushSettingsActionResult> {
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
  } catch {
    return { success: false, message: "清除失败，请稍后重试。" };
  }
}

export async function saveProwlarrConfigAction(input: {
  baseURL: string;
  apiKey: string;
}): Promise<{ success: true; baseURL: string; apiKeySet: boolean } | { success: false; message: string }> {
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
  } catch {
    return { success: false, message: "清除失败，请稍后重试。" };
  }
}

export async function saveJevConfigAction(input: {
  apiKey: string;
  baseUrl: string;
}): Promise<PushSettingsActionResult> {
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
  settings: Record<string, string>, targets?: readonly PushKey[],
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  const empty = { success: false, sentTo: [], results: [] };
  try {
    const access = await pushAccess();
    if (!access.success) return { ...empty, message: access.message };
    if (!Array.isArray(targets) || !targets.length || targets.some(key => !PUSH_CHANNEL_KEYS.includes(key))) {
      return { ...empty, message: "请选择要测试的通知渠道。" };
    }
    const { getAccountScopedSettings } = await import("../lib/workflow-runtime");
    const { createPinnedEndpointFetch, validatePushChannelInput } = await import("../lib/llm-endpoint-guard");
    const { sendPushNotificationDetails, PUSH_RECEIPT_MAX_BYTES } = await import("@media-track/workflow");
    const results = await sendPushNotificationDetails({
      targets,
      repository: getAccountScopedSettings(access.accountId, access.repo),
      overrideConfig: settings,
      notification: {
        id: "test_" + Date.now(), workflowRunId: "test", kind: "test",
        title: "巡影 Mediary 测试通知", body: "这是一条来自巡影的测试通知。", createdAt: new Date().toISOString(),
      },
      validate: async (key, value) => (await validatePushChannelInput(key, value, { isOwner: true, strictDns: true })).ok,
      fetchImpl: createPinnedEndpointFetch({ streamResponse: true, maxResponseBytes: PUSH_RECEIPT_MAX_BYTES }),
    });
    const sentTo = results.filter(row => row.accepted).map(row => row.key);
    const success = sentTo.length > 0 && sentTo.length === new Set(targets).size;
    const message = success ? (sentTo.length === 1 && sentTo[0] === "webhook" ? "Webhook 端点已接受测试请求。" : "所选渠道均已接受测试请求。")
      : sentTo.length ? "仅部分渠道接受了测试请求。" : results.find(row => row.reason)?.reason ?? "未收到任何成功回执。";
    return { success, sentTo, results, message };
  } catch {
    return { ...empty, message: "未能确认通知结果，请检查配置后重试。" };
  }
}

// ── Agent memory (work detail page + Settings → AI 模型) ──────────────────────
// Writes use requireAuthenticatedAccountId (like unbindStorageAction): an anonymous
// remote caller resolves to the shared acct_unauthenticated sentinel, and must not be
// able to change memory state for it. The throw lands in each action's catch → a
// failed result, nothing written.
type MemoryAddressInput = import("../lib/agent-memory-server").MemoryAddress;

export async function setAgentMemoryEnabledAction(enabled: boolean): Promise<PushSettingsActionResult> {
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

/** 设置 → 自动选片推荐. Any seat in a cinema may switch it; Sync carries the
 * newest choice to the host, desktops and phones. Off also stops a pick in flight. */
export async function setCueAutoRecommendationsAction(enabled: boolean): Promise<PushSettingsActionResult & { enabled?: boolean }> {
  assertNotDemo();
  if (typeof enabled !== "boolean") return { success: false, message: "设置值无效。" };
  let saved: { accountId: string; repository: import("@media-track/workflow").WorkflowRepository };
  let modules: {
    readCueAutoRecommendations: typeof import("../lib/feed/cue-auto-recommendations").readCueAutoRecommendations;
    cancelBackgroundEditionForLiveTurn: typeof import("../lib/feed/edition").cancelBackgroundEditionForLiveTurn;
    wakeProgressSync: typeof import("../lib/sync/v2-access").wakeProgressSync;
  };
  try {
    // Load every follow-up first: once the value is stored, a failed side
    // effect must never be reported as a failed save.
    const [{ getWorkflowRepository, requireAuthenticatedAccountId }, preference, access, edition, sync] = await Promise.all([
      import("../lib/workflow-runtime"), import("../lib/feed/cue-auto-recommendations"), import("../lib/sync/access"),
      import("../lib/feed/edition"), import("../lib/sync/v2-access"),
    ]);
    modules = { readCueAutoRecommendations: preference.readCueAutoRecommendations,
      cancelBackgroundEditionForLiveTurn: edition.cancelBackgroundEditionForLiveTurn, wakeProgressSync: sync.wakeProgressSync };
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if (!(await access.canSetCueAutoRecommendations(accountId, repository))) {
      return { success: false, message: access.CUE_PREFERENCE_UPGRADE_MESSAGE };
    }
    await repository.setAccountSetting(accountId, preference.CUE_AUTO_RECOMMENDATIONS_SETTING_KEY, enabled ? "1" : "0");
    saved = { accountId, repository };
  } catch {
    return { success: false, message: "未能保存，请重试。" };
  }
  const { accountId, repository } = saved;
  if (!enabled) {
    try { modules.cancelBackgroundEditionForLiveTurn(accountId); } catch { /* The write-back re-checks the switch. */ }
  }
  try { modules.wakeProgressSync(repository, accountId); } catch { /* The next sync cycle carries it. */ }
  try { revalidatePath("/feed"); } catch { /* The next visit reads the stored value. */ }
  const effective = await modules.readCueAutoRecommendations(repository, accountId).catch(() => enabled);
  return { success: true, enabled: effective };
}

/** Load the selected scope only, after the owner opens the experience sheet. */
export async function getAgentMemoryNotesAction(address: MemoryAddressInput) {
  assertNotDemo();
  const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  const { listMemoriesForUi, driveLabelerFor, toMemoryItem } = await import("../lib/agent-memory-server");
  const accountId = await requireAuthenticatedAccountId();
  const repo = getWorkflowRepository();
  if (!await canManageCinema(accountId, repo)) return null;
  const [items, label, works] = await Promise.all([
    listMemoriesForUi(repo, accountId, address), driveLabelerFor(repo, accountId),
    address.scope === "global" ? repo.listAgentMemoryWorks(accountId) : [],
  ]);
  return {
    items: items.map(item => toMemoryItem(item, label)),
    works: works.flatMap(({ key, title, count }) => {
      const match = /^tmdb_(movie|tv)_([1-9]\d*)$/.exec(key);
      if (!match || !Number.isSafeInteger(Number(match[2]))) return [];
      const address: MemoryAddressInput = { scope: "title", mediaType: match[1] === "movie" ? "movie" : "tv", tmdbId: Number(match[2]) };
      return [{ address, count, title: title || (address.mediaType === "movie" ? "电影 " : "剧集 ") + address.tmdbId }];
    }),
  };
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

    const [prevEmbyUrl, prevJellyfinUrl, prevPlexUrl, prevEmbyKey, prevJellyfinKey, prevPlexKey] = await Promise.all([
      repository.getAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.embyUrl),
      repository.getAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.jellyfinUrl),
      repository.getAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.plexUrl),
      repository.getAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.embyApiKey),
      repository.getAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey),
      repository.getAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.plexToken),
    ]);

    const guards: Array<{ key: string; expectedValue: string | null }> = [];
    // Check completeness & prevent cross-origin credential forwarding when a server URL origin
    // changes without a freshly supplied secret.
    const checkPair = (
      nextUrl: string | undefined,
      urlKey: string,
      prevUrl: string | null,
      typedSecret: string | undefined,
      secretKey: string,
      prevSecret: string | null,
      serverLabel: string,
    ): string | null => {
      if (nextUrl === undefined) return null;
      const cleanUrl = nextUrl.trim();
      if (!cleanUrl) return null;
      if (typedSecret?.trim()) return null;
      const cleanPrev = prevUrl?.trim() ?? "";
      if (!cleanPrev || !sameLlmOrigin(cleanUrl, cleanPrev)) {
        return `${serverLabel} 更换地址后需要重新填写密钥 / Token（不会沿用旧地址密钥）`;
      }
      if (!prevSecret?.trim()) {
        return `${serverLabel} 需要同时填写密钥 / Token`;
      }
      guards.push(
        { key: urlKey, expectedValue: prevUrl },
        { key: secretKey, expectedValue: prevSecret },
      );
      return null;
    };

    const pairError =
      checkPair(
        input.embyUrl,
        MEDIA_SERVER_SETTING_KEYS.embyUrl,
        prevEmbyUrl,
        input.embyApiKey,
        MEDIA_SERVER_SETTING_KEYS.embyApiKey,
        prevEmbyKey,
        "Emby",
      ) ??
      checkPair(
        input.jellyfinUrl,
        MEDIA_SERVER_SETTING_KEYS.jellyfinUrl,
        prevJellyfinUrl,
        input.jellyfinApiKey,
        MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey,
        prevJellyfinKey,
        "Jellyfin",
      ) ??
      checkPair(
        input.plexUrl,
        MEDIA_SERVER_SETTING_KEYS.plexUrl,
        prevPlexUrl,
        input.plexToken,
        MEDIA_SERVER_SETTING_KEYS.plexToken,
        prevPlexKey,
        "Plex",
      );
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

    // URL, secret and delay must commit together. A failed change must not
    // clear the live server's credential, even when the origin is changing.
    const entries = normalizedUrls.map(([key, value]) => ({ key, value }));
    for (const [url, secret, key] of [
      [input.embyUrl, input.embyApiKey, MEDIA_SERVER_SETTING_KEYS.embyApiKey],
      [input.jellyfinUrl, input.jellyfinApiKey, MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey],
      [input.plexUrl, input.plexToken, MEDIA_SERVER_SETTING_KEYS.plexToken],
    ] as const) {
      if (url !== undefined && !url.trim()) entries.push({ key, value: "" });
      else if (secret?.trim()) entries.push({ key, value: secret.trim() });
    }
    if (typedWebhook) {
      const checked = validateMediaServerUrl(typedWebhook, { allowQuery: true });
      if (checked.ok) entries.push({ key: MEDIA_SERVER_SETTING_KEYS.webhookUrl, value: checked.url });
    }
    if (input.delaySeconds !== undefined) {
      entries.push({ key: MEDIA_SERVER_SETTING_KEYS.delaySeconds, value: String(parseMediaServerDelaySeconds(String(input.delaySeconds))) });
    }
    if (!entries.length) return { success: false, message: "无法保存这份配置。" };
    if (guards.length > 0) {
      if (!repository.compareAndSetAccountSettingsGuarded) {
        return { success: false, message: "无法保存这份配置。" };
      }
      const committed = await repository.compareAndSetAccountSettingsGuarded(accountId, guards, entries);
      if (!committed) {
        return { success: false, message: "媒体服务器配置已在别处更新，请刷新后重试。" };
      }
      return { success: true };
    }
    if (!repository.setAccountSettingsBatch) return { success: false, message: "无法保存这份配置。" };
    await repository.setAccountSettingsBatch(accountId, entries);
    return { success: true };
  } catch {
    return { success: false, message: "未能保存，请稍后重试。" };
  }
}

const MEDIA_SERVER_CHANNEL_META: Record<
  import("@media-track/workflow").MediaServerChannelKey,
  {
    urlField: keyof Pick<MediaServerFormInput, "embyUrl" | "jellyfinUrl" | "plexUrl" | "webhookUrl">;
    clearKeys: (keys: typeof import("@media-track/workflow").MEDIA_SERVER_SETTING_KEYS) => string[];
  }
> = {
  emby: { urlField: "embyUrl", clearKeys: k => [k.embyUrl, k.embyApiKey] },
  jellyfin: { urlField: "jellyfinUrl", clearKeys: k => [k.jellyfinUrl, k.jellyfinApiKey] },
  plex: { urlField: "plexUrl", clearKeys: k => [k.plexUrl, k.plexToken] },
  webhook: { urlField: "webhookUrl", clearKeys: k => [k.webhookUrl] },
};

export async function clearMediaServerChannelAction(
  channel: string,
): Promise<PushSettingsActionResult> {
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

    const keys = MEDIA_SERVER_CHANNEL_META[channel as import("@media-track/workflow").MediaServerChannelKey]
      .clearKeys(MEDIA_SERVER_SETTING_KEYS);
    if (!repository.setAccountSettingsBatch) return { success: false, message: "无法清除配置。" };
    await repository.setAccountSettingsBatch(accountId, keys.map(key => ({ key, value: "" })));
    return { success: true };
  } catch {
    return { success: false, message: "未能清除，请稍后重试。" };
  }
}

export async function getMediaServerSettingsAction(scope: string) {
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    const { requireAuthenticatedAccountId, getWorkflowRepository, getAccountScopedSettings } = await import("../lib/workflow-runtime");
    const { cueMemoryScope } = await import("../lib/cue/memory-scope");
    const { MEDIA_SERVER_SETTING_KEYS: keys, readMediaServerConfig } = await import("@media-track/workflow");
    const accountId = await requireAuthenticatedAccountId();
    const repo = getWorkflowRepository();
    if (!await resolveCurrentIsOwner() || !await canManageCinema(accountId, repo) || cueMemoryScope(repo, accountId) !== scope) return null;
    const settings = getAccountScopedSettings(accountId, repo);
    const [effective, embyUrl, embyKey, jellyfinUrl, jellyfinKey, plexUrl, plexToken, webhook] = await Promise.all([
      readMediaServerConfig(settings), settings.getOwnSetting(keys.embyUrl), settings.getOwnSetting(keys.embyApiKey),
      settings.getOwnSetting(keys.jellyfinUrl), settings.getOwnSetting(keys.jellyfinApiKey),
      settings.getOwnSetting(keys.plexUrl), settings.getOwnSetting(keys.plexToken), settings.getOwnSetting(keys.webhookUrl),
    ]);
    if (scope !== cueMemoryScope(repo, accountId)) return null;
    return {
      delaySeconds: effective.delaySeconds,
      emby: { url: embyUrl ?? "", saved: !!embyKey?.trim(), configured: !!effective.emby },
      jellyfin: { url: jellyfinUrl ?? "", saved: !!jellyfinKey?.trim(), configured: !!effective.jellyfin },
      plex: { url: plexUrl ?? "", saved: !!plexToken?.trim(), configured: !!effective.plex },
      webhook: { url: "", saved: !!webhook?.trim(), configured: !!effective.webhookUrl },
    };
  } catch { return null; }
}

export async function testMediaServerRefreshAction(
  draft?: MediaServerFormInput,
  target?: import("@media-track/workflow").MediaServerChannelKey,
): Promise<PushSettingsActionResult & { refreshed?: string[] }> {
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "请先登录后再测试媒体服务器刷新。" };
    }
    const { MEDIA_SERVER_CHANNEL_KEYS, MEDIA_SERVER_SETTING_KEYS, refreshConfiguredMediaServers } = await import("@media-track/workflow");
    const { sameLlmOrigin } = await import("../lib/llm-endpoint-guard");
    const { getAccountScopedSettings, getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    if (!(await canManageCinema(accountId, getWorkflowRepository()))) return cinemaManagedFailure;
    const scoped = getAccountScopedSettings(accountId);
    // Older clients may submit one explicit URL. Never expand a missing
    // target to the other configured destinations.
    const explicit = MEDIA_SERVER_CHANNEL_KEYS.filter(c => draft?.[MEDIA_SERVER_CHANNEL_META[c].urlField]?.trim());
    const channel = target ?? (explicit.length === 1 ? explicit[0] : undefined);
    if (!channel || !MEDIA_SERVER_CHANNEL_KEYS.includes(channel)) return { success: false, message: "请选择要测试的媒体服务器。" };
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
        if (item.label.toLowerCase() !== channel) continue;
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
      target: channel,
      delayMs: 0,
      ...(draft ? { overrides: draft } : {}),
    });
    if (summary.refreshed.length === 0 && summary.failures.length === 0) {
      return { success: false, message: "尚未配置任何媒体服务器或入库 Webhook" };
    }
    if (summary.failures.length > 0) {
      const detail = summary.failures.map(f => f.server + " " + (f.error.match(/HTTP [0-9]{3}/)?.[0] ?? "未收到成功回执")).join("、");
      return {
        success: false,
        message: `刷新失败：${detail}`,
        ...(summary.refreshed.length > 0 ? { refreshed: summary.refreshed } : {}),
      };
    }
    return { success: true, refreshed: summary.refreshed };
  } catch {
    return { success: false, message: "刷新失败，请检查服务地址和凭据。" };
  }
}

export interface VirtualEmbyActionResult {
  ok: boolean;
  token?: string;
  message?: string;
}

// Token administration is independent of where a player may stream. A
// password-authenticated remote owner has the same host rights as a LAN owner.
async function manageVirtualEmby(operation: "read" | "rotate" | "enable" | "disable", scope?: string): Promise<VirtualEmbyActionResult> {
  assertNotDemo();
  const denied = { ok: false, message: "请在影院主机上登录后操作。" };
  if (resolveIsDesktop()) return denied;
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const { cueMemoryScope } = await import("../lib/cue/memory-scope");
    const accountId = await requireAuthenticatedAccountId();
    const repo = getWorkflowRepository();
    const expected = scope ?? cueMemoryScope(repo, accountId);
    const authorized = async () => await resolveCurrentIsOwner() && await canManageCinema(accountId, repo) &&
      cueMemoryScope(repo, accountId) === expected;
    if (!await authorized()) return denied;
    const { ensureVirtualEmbyServerId, ensureVirtualEmbyToken, isVirtualEmbyEnabled,
      regenerateVirtualEmbyToken, setVirtualEmbyEnabled } = await import("@media-track/workflow");
    if (operation === "read" || operation === "rotate") {
      if (!await isVirtualEmbyEnabled(repo) || !await authorized()) return denied;
      const token = operation === "rotate"
        ? await regenerateVirtualEmbyToken(repo, accountId)
        : await ensureVirtualEmbyToken(repo, accountId);
      if (!await authorized()) return denied;
      if (operation === "rotate") revalidatePath("/show/[tmdbId]", "page");
      return { ok: true, token };
    }
    if (operation === "enable") {
      await ensureVirtualEmbyServerId(repo);
      if (!await authorized()) return denied;
      await ensureVirtualEmbyToken(repo, accountId);
    }
    if (!await authorized()) return denied;
    await setVirtualEmbyEnabled(repo, operation === "enable");
    revalidatePath("/settings");
    revalidatePath("/show/[tmdbId]", "page");
    return { ok: true };
  } catch {
    return { ok: false, message: "无法管理直连服务，请刷新后重试。" };
  }
}

export async function setVirtualEmbyEnabledAction(enabled: boolean, scope?: string): Promise<VirtualEmbyActionResult> {
  if (typeof enabled !== "boolean") return { ok: false, message: "无效的服务状态。" };
  return manageVirtualEmby(enabled ? "enable" : "disable", scope);
}

export async function getVirtualEmbyTokenAction(scope?: string) {
  return manageVirtualEmby("read", scope);
}

export async function regenerateVirtualEmbyTokenAction(scope?: string) {
  return manageVirtualEmby("rotate", scope);
}

export interface VirtualEmbyBackfillActionResult {
  ok: boolean;
  snapshot?: import("../lib/virtual-emby-backfill-runner").VirtualEmbyBackfillJobSnapshot;
  message?: string;
}

/** Start asynchronous historical library indexing (`storageDirectoryId` -> `episode_copies`)
 *  for the current account so pre-existing media appears in Virtual Emby (owner-only). */
export async function startVirtualEmbyBackfillAction(): Promise<VirtualEmbyBackfillActionResult> {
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
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!await resolveCurrentIsOwner()) return { ok: false, message: "请先登录。" };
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

export async function cancelVirtualEmbyBackfillAction(leaseId: string): Promise<VirtualEmbyBackfillActionResult> {
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    const { requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    if (!await resolveCurrentIsOwner() || !await canManageCinema(accountId)) return { ok: false, message: CINEMA_MANAGED_MESSAGE };
    const { cancelVirtualEmbyBackfill } = await import("../lib/virtual-emby-backfill-runner");
    if (await cancelVirtualEmbyBackfill(accountId, leaseId)) return { ok: true };
    return { ok: false, message: "任务已变化或正在保存，请刷新后查看。" };
  } catch {
    return { ok: false, message: "未能中止校准，请稍后重试。" };
  }
}
