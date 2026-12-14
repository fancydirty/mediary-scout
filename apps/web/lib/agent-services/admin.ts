import {
  createAgentModel,
  ensureVirtualEmbyServerId,
  ensureVirtualEmbyToken,
  FREE_LLM_PRESET,
  isFreeLlmPreset,
  isVirtualEmbyEnabled,
  llmConfigError,
  MAX_MEDIA_SERVER_DELAY_SECONDS,
  MEDIA_SERVER_SETTING_KEYS,
  normalizeLlmBaseUrl,
  parseMediaServerDelaySeconds,
  refreshConfiguredMediaServers,
  regenerateVirtualEmbyToken,
  sendPushNotifications,
  setVirtualEmbyEnabled,
  validateMediaServerUrl,
  VIRTUAL_EMBY_SETTING_KEYS,
  type MediaType,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  isMaskedPlaceholder,
  maskSecret,
  readAgentConfig,
  writeAgentConfig,
  type AgentConfigView,
  type AgentConfigWriteInput,
} from "../agent-api/config-io";
import {
  AGENT_MEMORY_ENABLED_SETTING_KEY,
  deleteMemoryFromUi,
  driveLabelerFor,
  isAgentMemoryEnabled,
  listMemoriesForUi,
  memoryStatsForUi,
  toMemoryItem,
  type MemoryAddress,
  type MemoryItem,
  type MemoryStats,
} from "../agent-memory-server";
import { isAutoUpdateTime } from "../auto-update-schedule";
import { isDemoMode } from "../demo-mode";
import { invalidateReleaseFeedCache } from "../release-feed-server";
import {
  resolveInstanceConnectHostname,
  resolveInstanceTunnelToken,
  resolveRemoteAccessState,
  type RemoteAccessState,
} from "../remote-access";
import {
  assrtPills,
  haisouPills,
  isEnvBackedValue,
  jevPills,
  llmPills,
  pansouPills,
  prowlarrPills,
  tmdbPills,
  type ServicePill,
} from "../service-status";
import { isAttentionItemId, type SettingsAttentionSummary } from "../settings-attention";
import {
  dismissSettingsAttentionItem,
  loadSettingsAttentionSummary,
} from "../settings-attention-server";
import type { UpdateView } from "../update-state";
import { loadUpdateView } from "../update-view-server";
import { requestUpdate } from "../updater-client";
import {
  getVirtualEmbyBackfillStatus,
  startVirtualEmbyBackfill,
  type VirtualEmbyBackfillJobSnapshot,
} from "../virtual-emby-backfill-runner";
import {
  ASSRT_TOKEN_SETTING_KEY,
  AUTO_UPDATE_ENABLED_SETTING_KEY,
  AUTO_UPDATE_FAIL_STREAK_SETTING_KEY,
  AUTO_UPDATE_TIME_SETTING_KEY,
  clearPan115GlobalMirrorForUnboundDrive,
  DAILY_SWEEP_TIME_SETTING_KEY,
  DAILY_SWEEP_TIMES_SETTING_KEY,
  getAccountConnectedStorages,
  getAccountScopedSettings,
  getAssrtToken,
  getAutoUpdateSettings,
  getHaisouApiKey,
  HAISOU_API_KEY_SETTING_KEY,
  getJevBaseUrlOverride,
  getJevConfig,
  getLlmConfig,
  getProwlarrConfig,
  getWorkflowRepository,
  isJevPrefilterActive,
  isMultiUserEnabled,
  JEV_API_KEY_SETTING_KEY,
  JEV_BASE_URL_SETTING_KEY,
  JEV_MODEL_SETTING_KEY,
  LLM_API_KEY_SETTING_KEY,
  LLM_BASE_URL_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  MAX_DAILY_SWEEP_TIMES,
  MAX_PATROL_CONCURRENCY,
  PANSOU_BASE_URL_SETTING_KEY,
  PANSOU_HEALTH_SETTING_KEY,
  PATROL_CONCURRENCY_SETTING_KEY,
  PROWLARR_API_KEY_SETTING_KEY,
  PROWLARR_BASE_URL_SETTING_KEY,
  resolveAgentModelConfig,
  resolveIsDesktop,
  setAccountDriveOrder,
  testConnection,
  TMDB_API_KEY_SETTING_KEY,
  UNAUTHENTICATED_ACCOUNT_ID,
  untrackTrackedTitle,
  type ConnectedStorageView,
} from "../workflow-runtime";
import {
  assertWritable,
  fail,
  getMcpAdminStatus,
  isWorkspaceNotFoundError,
  normalizeAcquisitionMediaType,
  normalizeStorageIdParam,
  ok,
  parsePositiveIntId,
  type McpAdminStatus,
  type ServiceResult,
} from "./types";

async function isOwnerAccount(
  repo: Pick<WorkflowRepository, "getAccountById">,
  accountId: string,
): Promise<boolean> {
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID) return false;
  if (!isMultiUserEnabled()) return true;
  const account = await repo.getAccountById(accountId);
  return account?.isOwner ?? false;
}

export interface MediaServersMaskedView {
  emby: { url: string | null; apiKey: string | null };
  jellyfin: { url: string | null; apiKey: string | null };
  plex: { url: string | null; token: string | null };
  webhookUrl: string | null;
  delaySeconds: number;
}

export interface SystemStatusResult {
  deployment: {
    isDemo: boolean;
    isDesktop: boolean;
    isMultiUser: boolean;
  };
  remoteAccess: RemoteAccessState;
  drives: ConnectedStorageView[];
  mediaServers: MediaServersMaskedView;
  virtualEmby: {
    enabled: boolean;
    serverId: string | null;
    tokenConfigured: boolean;
    backfill: VirtualEmbyBackfillJobSnapshot;
  };
  attention: SettingsAttentionSummary;
  serviceStatus: {
    llm: ServicePill[];
    jev: ServicePill[];
    tmdb: ServicePill[];
    pansou: ServicePill[];
    prowlarr: ServicePill[];
    haisou: ServicePill[];
    assrt: ServicePill[];
  };
  update: UpdateView & {
    autoUpdate: { enabled: boolean; time: string };
  };
  mcpAdmin: McpAdminStatus;
}

export async function getSystemStatusService(
  accountId: string,
): Promise<ServiceResult<SystemStatusResult>> {
  const repo = getWorkflowRepository();
  const scoped = getAccountScopedSettings(accountId, repo);

  const [
    tunnelToken,
    hostname,
    drives,
    embyUrl,
    embyApiKey,
    jellyfinUrl,
    jellyfinApiKey,
    plexUrl,
    plexToken,
    webhookUrl,
    delayRaw,
    virtualEmbyEnabled,
    virtualEmbyServerId,
    virtualEmbyToken,
    backfill,
    attention,
    resolvedLlm,
    dbLlm,
    jevCfg,
    jevModel,
    dbJevKey,
    userTmdbKey,
    pansouDbUrl,
    pansouHealth,
    prowlarrCfg,
    dbProwlarrUrl,
    dbProwlarrKey,
    haisouKey,
    dbHaisouKey,
    assrtToken,
    updateView,
    autoUpdate,
    mcpAdmin,
  ] = await Promise.all([
    resolveInstanceTunnelToken().catch(() => undefined),
    resolveInstanceConnectHostname().catch(() => null),
    getAccountConnectedStorages({ includeSpace: true, accountId }),
    scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.embyUrl),
    scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.embyApiKey),
    scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinUrl),
    scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey),
    scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.plexUrl),
    scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.plexToken),
    scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.webhookUrl),
    scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.delaySeconds),
    isVirtualEmbyEnabled(repo),
    repo.getSetting(VIRTUAL_EMBY_SETTING_KEYS.serverId),
    repo.getAccountSetting(accountId, VIRTUAL_EMBY_SETTING_KEYS.token),
    getVirtualEmbyBackfillStatus(accountId),
    loadSettingsAttentionSummary({ accountId }),
    resolveAgentModelConfig(scoped),
    getLlmConfig({ getSetting: (k) => repo.getAccountSetting(accountId, k) }),
    getJevConfig(scoped),
    scoped.getSetting(JEV_MODEL_SETTING_KEY),
    scoped.getOwnSetting(JEV_API_KEY_SETTING_KEY),
    repo.getAccountSetting(accountId, TMDB_API_KEY_SETTING_KEY),
    scoped.getSetting(PANSOU_BASE_URL_SETTING_KEY),
    scoped.getSetting(PANSOU_HEALTH_SETTING_KEY),
    getProwlarrConfig(scoped),
    repo.getAccountSetting(accountId, PROWLARR_BASE_URL_SETTING_KEY),
    repo.getAccountSetting(accountId, PROWLARR_API_KEY_SETTING_KEY),
    getHaisouApiKey(scoped),
    repo.getAccountSetting(accountId, HAISOU_API_KEY_SETTING_KEY),
    getAssrtToken(scoped),
    loadUpdateView(),
    getAutoUpdateSettings(repo),
    getMcpAdminStatus(repo),
  ]);

  const remoteAccess: RemoteAccessState = tunnelToken
    ? await resolveRemoteAccessState({ token: tunnelToken, hostname })
    : { kind: "not_provisioned" };

  const fromFreePreset = isFreeLlmPreset(resolvedLlm);
  const llmFromEnv =
    !fromFreePreset &&
    (isEnvBackedValue(dbLlm.baseURL, resolvedLlm.baseURL) ||
      isEnvBackedValue(dbLlm.modelId, resolvedLlm.modelId));

  const status: SystemStatusResult = {
    deployment: {
      isDemo: isDemoMode(),
      isDesktop: resolveIsDesktop(),
      isMultiUser: isMultiUserEnabled(),
    },
    remoteAccess,
    drives,
    mediaServers: {
      emby: { url: embyUrl?.trim() || null, apiKey: maskSecret(embyApiKey) },
      jellyfin: { url: jellyfinUrl?.trim() || null, apiKey: maskSecret(jellyfinApiKey) },
      plex: { url: plexUrl?.trim() || null, token: maskSecret(plexToken) },
      webhookUrl: webhookUrl?.trim() || null,
      delaySeconds: parseMediaServerDelaySeconds(delayRaw),
    },
    virtualEmby: {
      enabled: virtualEmbyEnabled,
      serverId: virtualEmbyServerId?.trim() || null,
      tokenConfigured: Boolean(virtualEmbyToken?.trim()),
      backfill,
    },
    attention,
    serviceStatus: {
      llm: llmPills({
        baseURL: resolvedLlm.baseURL ?? "",
        modelId: resolvedLlm.modelId ?? "",
        fromEnv: llmFromEnv,
        fromFreePreset,
      }),
      jev: jevPills({
        apiKeySet: Boolean(jevCfg.apiKey),
        healthy: jevCfg.health === "ok",
        active: isJevPrefilterActive(jevCfg),
        model: jevModel?.trim() || null,
        fromEnv: isEnvBackedValue(dbJevKey, jevCfg.apiKey),
      }),
      tmdb: tmdbPills({
        userKeySet: Boolean(userTmdbKey?.trim()),
        envKeySet: Boolean(process.env.TMDB_READ_TOKEN?.trim()),
      }),
      pansou: pansouPills({
        dbBaseURL: pansouDbUrl ?? "",
        envBaseURL: process.env.PANSOU_BASE_URL ?? "",
        health: pansouHealth ?? null,
      }),
      prowlarr: prowlarrPills({
        baseURL: prowlarrCfg.baseURL ?? "",
        apiKeySet: Boolean(prowlarrCfg.apiKey),
        fromEnv:
          isEnvBackedValue(dbProwlarrUrl, prowlarrCfg.baseURL) ||
          isEnvBackedValue(dbProwlarrKey, prowlarrCfg.apiKey),
      }),
      haisou: haisouPills({
        apiKeySet: Boolean(haisouKey),
        fromEnv: isEnvBackedValue(dbHaisouKey, haisouKey),
      }),
      assrt: assrtPills({
        tokenSet: Boolean(assrtToken),
      }),
    },
    update: {
      ...updateView,
      autoUpdate,
    },
    mcpAdmin,
  };

  return ok(
    status,
    `系统状态：${drives.length} 块网盘，${attention.count} 条待处理提醒，mcp:admin=${mcpAdmin.mode}(${mcpAdmin.enabled ? "已开启" : "已关闭"})。`,
  );
}

export interface GetConfigAndMemoryInput {
  scope?: "global" | "title";
  tmdbId?: number;
  mediaType?: MediaType;
}

export interface ConfigAndMemoryResult {
  config: AgentConfigView;
  memoryEnabled: boolean;
  memoryStats: MemoryStats;
  scope: "global" | "title";
  memories: MemoryItem[];
}

export async function getConfigAndMemoryService(
  accountId: string,
  input: GetConfigAndMemoryInput = {},
): Promise<ServiceResult<ConfigAndMemoryResult>> {
  const scope: "global" | "title" = input.scope ?? (input.tmdbId !== undefined ? "title" : "global");
  if (scope !== "global" && scope !== "title") {
    return fail("VALIDATION_ERROR", "scope 仅支持 global 或 title。");
  }

  let address: MemoryAddress = { scope: "global" };
  if (scope === "title") {
    const tmdbId = parsePositiveIntId(input.tmdbId);
    if (!tmdbId) {
      return fail("VALIDATION_ERROR", "scope=title 时需要正整数 tmdbId。");
    }
    const normalizedType = normalizeAcquisitionMediaType(input.mediaType);
    if (!normalizedType) {
      return fail("VALIDATION_ERROR", "scope=title 时 mediaType 仅支持 movie、tv 或 anime。");
    }
    address = { scope: "title", mediaType: normalizedType, tmdbId };
  }

  const repo = getWorkflowRepository();
  const [config, memoryEnabled, memoryStats, rawMemories, driveLabel] = await Promise.all([
    readAgentConfig(accountId),
    isAgentMemoryEnabled(repo, accountId),
    memoryStatsForUi(repo, accountId, new Date()),
    listMemoriesForUi(repo, accountId, address),
    driveLabelerFor(repo, accountId),
  ]);

  const memories = rawMemories.map((m) => toMemoryItem(m, driveLabel));
  return ok(
    {
      config,
      memoryEnabled,
      memoryStats,
      scope,
      memories,
    },
    `已读取脱敏配置与记忆（共 ${memories.length} 条${scope === "title" ? "作品记忆" : "全局记忆"}）。`,
  );
}

export type UpdatePreferenceAction =
  | "set_agent_memory_enabled"
  | "dismiss_attention"
  | "drive_test"
  | "drive_set_order"
  | "set_virtual_emby_enabled"
  | "start_virtual_emby_backfill"
  | "test_llm"
  | "test_push"
  | "test_media_server_refresh"
  | "check_updates"
  | "set_auto_update"
  | "restore_free_llm";

export interface UpdatePreferencesInput {
  qualityPreference?: string;
  selectionPreference?: string;
  preferredLanguage?: string;
  dailySweepTimes?: string[];
  patrolConcurrency?: number;
  action?: UpdatePreferenceAction;
  enabled?: boolean;
  attentionId?: string;
  storageId?: string;
  driveOrder?: string[];
  autoUpdateTime?: string;
  time?: string;
}

const SWEEP_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function updatePreferencesService(
  accountId: string,
  input: UpdatePreferencesInput,
): Promise<ServiceResult<Record<string, unknown>>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const prefPatch: AgentConfigWriteInput = {};
  if (input.qualityPreference !== undefined) prefPatch.qualityPreference = input.qualityPreference;
  if (input.selectionPreference !== undefined) prefPatch.selectionPreference = input.selectionPreference;
  if (input.preferredLanguage !== undefined) prefPatch.preferredLanguage = input.preferredLanguage;

  let normalizedSweepTimes: string[] | undefined;
  if (input.dailySweepTimes !== undefined) {
    if (!Array.isArray(input.dailySweepTimes) || input.dailySweepTimes.length === 0) {
      return fail("VALIDATION_ERROR", "至少需要 1 个巡检时间点", { details: { field: "dailySweepTimes" } });
    }
    if (input.dailySweepTimes.length > MAX_DAILY_SWEEP_TIMES) {
      return fail("VALIDATION_ERROR", `最多设置 ${MAX_DAILY_SWEEP_TIMES} 个巡检时间点`, {
        details: { field: "dailySweepTimes" },
      });
    }
    const uniqueTimes = [...new Set(input.dailySweepTimes.map((t) => t.trim()))];
    for (const slot of uniqueTimes) {
      if (!SWEEP_HHMM_RE.test(slot)) {
        return fail("VALIDATION_ERROR", `无效时间格式 ${slot}，应为 00:00~23:59`, {
          details: { field: "dailySweepTimes" },
        });
      }
    }
    uniqueTimes.sort();
    normalizedSweepTimes = uniqueTimes;
  }

  if (input.patrolConcurrency !== undefined) {
    if (
      !Number.isInteger(input.patrolConcurrency) ||
      input.patrolConcurrency < 1 ||
      input.patrolConcurrency > MAX_PATROL_CONCURRENCY
    ) {
      return fail("VALIDATION_ERROR", `巡检并发需为 1~${MAX_PATROL_CONCURRENCY} 的整数`, {
        details: { field: "patrolConcurrency" },
      });
    }
  }

  const hasPrefUpdates =
    Object.keys(prefPatch).length > 0 ||
    normalizedSweepTimes !== undefined ||
    input.patrolConcurrency !== undefined;
  if (!hasPrefUpdates && !input.action) {
    return fail("VALIDATION_ERROR", "请至少提供一项偏好字段或安全操作 action。");
  }

  const repo = getWorkflowRepository();
  const updatedFields: string[] = [];

  if (Object.keys(prefPatch).length > 0) {
    const written = await writeAgentConfig(accountId, prefPatch);
    if (!written.ok) {
      return fail("VALIDATION_ERROR", written.message, { details: { field: written.field } });
    }
    updatedFields.push(...written.updated);
  }
  if (normalizedSweepTimes !== undefined) {
    await repo.setSetting(DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify(normalizedSweepTimes));
    await repo.setSetting(DAILY_SWEEP_TIME_SETTING_KEY, normalizedSweepTimes[0]!);
    updatedFields.push("dailySweepTimes");
  }
  if (input.patrolConcurrency !== undefined) {
    await repo.setSetting(PATROL_CONCURRENCY_SETTING_KEY, String(input.patrolConcurrency));
    updatedFields.push("patrolConcurrency");
  }

  if (!input.action) {
    return ok(
      { updated: updatedFields },
      `已更新偏好设置：${updatedFields.join(", ")}。`,
    );
  }

  switch (input.action) {
    case "set_agent_memory_enabled": {
      if (typeof input.enabled !== "boolean") {
        return fail("VALIDATION_ERROR", "set_agent_memory_enabled 需要 boolean 类型的 enabled。");
      }
      await repo.setAccountSetting(
        accountId,
        AGENT_MEMORY_ENABLED_SETTING_KEY,
        input.enabled ? "1" : "0",
      );
      return ok(
        { action: input.action, enabled: input.enabled, updated: updatedFields },
        `已${input.enabled ? "开启" : "关闭"} Agent 长期记忆。`,
      );
    }

    case "dismiss_attention": {
      const id = typeof input.attentionId === "string" ? input.attentionId.trim() : "";
      if (!id || !isAttentionItemId(id)) {
        return fail("VALIDATION_ERROR", "无效的 attentionId。");
      }
      await dismissSettingsAttentionItem(accountId, id);
      return ok(
        { action: input.action, attentionId: id, updated: updatedFields },
        `已忽略提醒 ${id}。`,
      );
    }

    case "drive_test": {
      const storageId = normalizeStorageIdParam(input.storageId);
      if (!storageId) {
        return fail("VALIDATION_ERROR", "drive_test 需要提供 storageId。");
      }
      const res = await testConnection(accountId, storageId);
      if (!res.ok && res.message === "找不到该网盘的凭证。") {
        return fail("NOT_FOUND", res.message);
      }
      return ok(
        { action: input.action, storageId, ...res, updated: updatedFields },
        `网盘检测结果（${res.status}）：${res.message}`,
      );
    }

    case "drive_set_order": {
      if (!Array.isArray(input.driveOrder) || input.driveOrder.length === 0) {
        return fail("VALIDATION_ERROR", "drive_set_order 需要非空的 driveOrder 数组。");
      }
      const cleanOrder = [...new Set(input.driveOrder.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))];
      if (cleanOrder.length === 0) {
        return fail("VALIDATION_ERROR", "driveOrder 中没有有效的网盘 ID。");
      }
      const storages = await repo.listConnectedStorages(accountId);
      const owned = new Set(storages.map((s) => s.id));
      const unknown = cleanOrder.filter((id) => !owned.has(id));
      if (unknown.length > 0) {
        return fail("NOT_FOUND", `以下网盘 ID 不属于当前账户：${unknown.join(", ")}`);
      }
      await setAccountDriveOrder(accountId, cleanOrder, repo);
      return ok(
        { action: input.action, driveOrder: cleanOrder, updated: updatedFields },
        `已更新网盘优先顺序（共 ${cleanOrder.length} 项）。`,
      );
    }

    case "set_virtual_emby_enabled": {
      if (!(await isOwnerAccount(repo, accountId))) {
        return fail("ADMIN_DISABLED", "只有站主可以开关虚拟 Emby 服务。");
      }
      if (typeof input.enabled !== "boolean") {
        return fail("VALIDATION_ERROR", "set_virtual_emby_enabled 需要 boolean 类型的 enabled。");
      }
      let tokenProvisioned = false;
      if (input.enabled) {
        await ensureVirtualEmbyServerId(repo);
        await ensureVirtualEmbyToken(repo, accountId);
        tokenProvisioned = true;
      }
      await setVirtualEmbyEnabled(repo, input.enabled);
      return ok(
        { action: input.action, enabled: input.enabled, tokenProvisioned, updated: updatedFields },
        `已${input.enabled ? "开启" : "关闭"}内置虚拟 Emby 服务。`,
      );
    }

    case "start_virtual_emby_backfill": {
      if (!(await isOwnerAccount(repo, accountId))) {
        return fail("ADMIN_DISABLED", "只有站主可以触发历史片源索引。");
      }
      let schedule: (task: Promise<void>) => void = (task) => {
        void task;
      };
      try {
        const { after } = await import("next/server");
        schedule = (task) => {
          try {
            after(() => task);
          } catch {
            void task;
          }
        };
      } catch {
        // Fallback to direct scheduling outside Next request scope
      }
      const snapshot = await startVirtualEmbyBackfill(accountId, { schedule });
      return ok(
        { action: input.action, snapshot, updated: updatedFields },
        `已触发虚拟 Emby 历史片源索引（当前状态：${snapshot.status}）。`,
      );
    }

    case "test_llm": {
      const cfg = await resolveAgentModelConfig(getAccountScopedSettings(accountId, repo));
      const configError = llmConfigError(cfg);
      if (configError) {
        return fail("LLM_NOT_CONFIGURED", configError);
      }
      try {
        const { generateText } = await import("ai");
        const model = createAgentModel(cfg);
        await generateText({ model, prompt: "ping" });
        return ok(
          { action: input.action, ok: true, modelId: cfg.modelId, updated: updatedFields },
          `LLM 连接正常 · ${cfg.modelId}`,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return fail("INTERNAL_ERROR", `LLM 连接失败：${msg.slice(0, 200)}`);
      }
    }

    case "test_push": {
      const scoped = getAccountScopedSettings(accountId, repo);
      const configFromDb: Record<string, string> = {};
      for (const key of ["bark", "serverchan", "wecom", "webhook"]) {
        configFromDb[key] = (await scoped.getSetting(`push_${key}`))?.trim() ?? "";
      }
      const sentTo = await sendPushNotifications({
        repository: scoped,
        notification: {
          id: `test_${Date.now()}`,
          workflowRunId: "test",
          kind: "test",
          title: "📢 Media Track 测试通知",
          body: "如果你收到这条消息，说明推送渠道配置成功！",
          createdAt: new Date().toISOString(),
        },
        overrideConfig: configFromDb,
      });
      return ok(
        { action: input.action, sentTo, updated: updatedFields },
        sentTo.length > 0
          ? `已向 ${sentTo.join(", ")} 发送测试推送。`
          : "未检测到已配置的推送渠道。",
      );
    }

    case "test_media_server_refresh": {
      if (!(await isOwnerAccount(repo, accountId))) {
        return fail("ADMIN_DISABLED", "只有站主可以测试媒体服务器刷新。");
      }
      const scoped = getAccountScopedSettings(accountId, repo);
      const summary = await refreshConfiguredMediaServers({
        repository: scoped,
        items: [{ titleName: "巡影测试入库刷新", mediaType: "movie", year: 2026 }],
        test: true,
        delayMs: 0,
      });
      if (summary.refreshed.length === 0 && summary.failures.length === 0) {
        return fail("NOT_FOUND", "尚未配置任何媒体服务器或入库 Webhook。");
      }
      if (summary.failures.length > 0) {
        const detail = summary.failures.map((f) => `${f.server}（${f.error}）`).join("；");
        return fail("INTERNAL_ERROR", `刷新失败：${detail}`, {
          details: { refreshed: summary.refreshed, failures: summary.failures },
        });
      }
      return ok(
        { action: input.action, refreshed: summary.refreshed, updated: updatedFields },
        `已成功触发媒体服务器刷新：${summary.refreshed.join(", ")}。`,
      );
    }

    case "check_updates": {
      if (!(await isOwnerAccount(repo, accountId))) {
        return fail("ADMIN_DISABLED", "只有站主可以检查版本更新。");
      }
      invalidateReleaseFeedCache();
      const view = await loadUpdateView({ updaterStatus: false });
      return ok(
        { action: input.action, view, updated: updatedFields },
        view.available
          ? `发现新版本 ${view.available.tag}（当前：${view.current.label}）。`
          : `已是最新版本或暂无更新（当前：${view.current.label}，状态：${view.status}）。`,
      );
    }

    case "set_auto_update": {
      if (!(await isOwnerAccount(repo, accountId))) {
        return fail("ADMIN_DISABLED", "只有站主可以修改自动更新设置。");
      }
      if (typeof input.enabled !== "boolean") {
        return fail("VALIDATION_ERROR", "set_auto_update 需要 boolean 类型的 enabled。");
      }
      const rawTime = (input.autoUpdateTime ?? input.time ?? "").trim();
      if (!isAutoUpdateTime(rawTime)) {
        return fail("VALIDATION_ERROR", "自动更新时间只能选择整点（如 04:00）。");
      }
      if (input.enabled) {
        await repo.setSetting(AUTO_UPDATE_TIME_SETTING_KEY, rawTime);
        await repo.setSetting(AUTO_UPDATE_ENABLED_SETTING_KEY, "1");
      } else {
        await repo.setSetting(AUTO_UPDATE_ENABLED_SETTING_KEY, "0");
        await repo.setSetting(AUTO_UPDATE_TIME_SETTING_KEY, rawTime);
      }
      return ok(
        { action: input.action, enabled: input.enabled, time: rawTime, updated: updatedFields },
        `已${input.enabled ? "开启" : "关闭"}每日自动更新（北京时间 ${rawTime}）。`,
      );
    }

    case "restore_free_llm": {
      const previousBaseUrl = await repo.getAccountSetting(accountId, LLM_BASE_URL_SETTING_KEY);
      try {
        await repo.setAccountSetting(
          accountId,
          LLM_BASE_URL_SETTING_KEY,
          normalizeLlmBaseUrl(FREE_LLM_PRESET.baseURL),
        );
        await repo.setAccountSetting(accountId, LLM_MODEL_ID_SETTING_KEY, FREE_LLM_PRESET.modelId);
        return ok(
          { action: input.action, modelId: FREE_LLM_PRESET.modelId, updated: updatedFields },
          `已切回出厂免费模型（${FREE_LLM_PRESET.modelId}）。`,
        );
      } catch (error) {
        if (previousBaseUrl !== undefined) {
          await repo
            .setAccountSetting(accountId, LLM_BASE_URL_SETTING_KEY, previousBaseUrl ?? "")
            .catch(() => undefined);
        }
        return fail(
          "INTERNAL_ERROR",
          `换回免费模型失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    default:
      return fail("VALIDATION_ERROR", `不支持的安全操作：${String(input.action)}`);
  }
}

export interface DeleteAgentMemoryInput {
  scope: "global" | "title";
  name: string;
  mediaType?: MediaType;
  tmdbId?: number;
}

export async function deleteAgentMemoryService(
  accountId: string,
  input: DeleteAgentMemoryInput,
): Promise<ServiceResult<{ scope: "global" | "title"; name: string }>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) {
    return fail("VALIDATION_ERROR", "记忆条目 name 不能为空。");
  }

  let address: MemoryAddress;
  if (input.scope === "global") {
    address = { scope: "global" };
  } else if (input.scope === "title") {
    const tmdbId = parsePositiveIntId(input.tmdbId);
    if (!tmdbId) {
      return fail("VALIDATION_ERROR", "scope=title 时需要正整数 tmdbId。");
    }
    const normalizedType = normalizeAcquisitionMediaType(input.mediaType);
    if (!normalizedType) {
      return fail("VALIDATION_ERROR", "scope=title 时 mediaType 仅支持 movie、tv 或 anime。");
    }
    address = { scope: "title", mediaType: normalizedType, tmdbId };
  } else {
    return fail("VALIDATION_ERROR", "scope 仅支持 global 或 title。");
  }

  const repo = getWorkflowRepository();
  const res = await deleteMemoryFromUi(repo, accountId, address, name);
  if (!res.success) {
    return fail(res.message.includes("无效") ? "VALIDATION_ERROR" : "NOT_FOUND", res.message);
  }
  return ok({ scope: input.scope, name }, `已删除记忆条目「${name}」。`);
}

export interface AdminMediaServerInput {
  embyUrl?: string;
  embyApiKey?: string;
  jellyfinUrl?: string;
  jellyfinApiKey?: string;
  plexUrl?: string;
  plexToken?: string;
  webhookUrl?: string;
  delaySeconds?: number;
}

export interface AdminManageEndpointsInput {
  llm?: { baseURL?: string; modelId?: string; apiKey?: string };
  pansouBaseUrl?: string;
  prowlarr?: { baseURL?: string; apiKey?: string };
  haisou?: { apiKey?: string };
  jev?: { baseUrl?: string; apiKey?: string; prefilterEnabled?: boolean };
  tmdbApiKey?: string;
  assrtToken?: string;
  push?: {
    bark?: string;
    serverchan?: string;
    wecom?: string;
    webhook?: string;
  };
  mediaServers?: AdminMediaServerInput;
  overwriteExisting?: boolean;
  confirm?: boolean;
}

function isNonBlank(value: string | null | undefined): boolean {
  return Boolean(value && value.trim().length > 0);
}

function assertSafeMediaServerHost(rawUrl: string, label: string): void {
  const host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host === "metadata.google.internal" ||
    host.startsWith("127.") ||
    host.startsWith("169.254.") ||
    host.startsWith("fe80:") ||
    host.startsWith("::ffff:127.") ||
    host.startsWith("::ffff:169.254.")
  ) {
    throw new Error(`${label} 不能指向本机回环或云元数据地址`);
  }
}

function validateSafeMediaServerEndpointUrl(
  rawUrl: string,
  label: string,
  allowQuery: boolean,
): { ok: true; url: string } | { ok: false; message: string } {
  const checked = validateMediaServerUrl(rawUrl, { allowQuery });
  if (!checked.ok) {
    return { ok: false, message: `${label}：${checked.message}` };
  }
  try {
    assertSafeMediaServerHost(checked.url, label);
  } catch (err) {
    return {
      ok: false,
      message: `${label}：${err instanceof Error ? err.message : "不安全的服务地址"}`,
    };
  }
  return { ok: true, url: checked.url };
}

export async function adminManageEndpointsService(
  accountId: string,
  input: AdminManageEndpointsInput,
): Promise<ServiceResult<{ updated: string[] }>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const repo = getWorkflowRepository();
  const adminStatus = await getMcpAdminStatus(repo);
  if (!adminStatus.enabled) {
    return fail(
      "ADMIN_DISABLED",
      "mcp:admin 当前处于关闭或已过期状态，拒绝修改服务端点与密钥。",
      { remediation: "请在 Web 设置页开启 mcp:admin（临时 15 分钟或常开）后重试。" },
    );
  }

  if (!(await isOwnerAccount(repo, accountId))) {
    return fail("ADMIN_DISABLED", "只有站主账户可以修改服务端点与密钥。");
  }

  // Guardrail 1: Reject any masked placeholder ("***") on all secret fields.
  const secretFields: Array<[string | undefined, string]> = [
    [input.llm?.apiKey, "llm.apiKey"],
    [input.prowlarr?.apiKey, "prowlarr.apiKey"],
    [input.haisou?.apiKey, "haisou.apiKey"],
    [input.jev?.apiKey, "jev.apiKey"],
    [input.tmdbApiKey, "tmdbApiKey"],
    [input.assrtToken, "assrtToken"],
    [input.push?.bark, "push.bark"],
    [input.push?.serverchan, "push.serverchan"],
    [input.push?.wecom, "push.wecom"],
    [input.push?.webhook, "push.webhook"],
    [input.mediaServers?.embyApiKey, "mediaServers.embyApiKey"],
    [input.mediaServers?.jellyfinApiKey, "mediaServers.jellyfinApiKey"],
    [input.mediaServers?.plexToken, "mediaServers.plexToken"],
  ];
  for (const [val, field] of secretFields) {
    if (val !== undefined && isMaskedPlaceholder(val)) {
      return fail(
        "MASKED_SECRET_REJECTED",
        `字段 ${field} 包含脱敏占位符（***），拒绝写入。请提供完整的新密钥或不传该字段。`,
        { details: { field } },
      );
    }
  }

  const scoped = getAccountScopedSettings(accountId, repo);

  // Guardrail 2: URL-swap credential exfiltration guard.
  // Swapping a credentialed service URL while leaving its stored secret intact is forbidden;
  // caller must either supply a new plaintext secret or explicitly clear it ("").
  if (input.llm?.baseURL !== undefined) {
    const nextUrl = normalizeLlmBaseUrl(input.llm.baseURL);
    const existingUrl = normalizeLlmBaseUrl((await scoped.getSetting(LLM_BASE_URL_SETTING_KEY)) ?? "");
    const hasExistingSecret = isNonBlank(await scoped.getSetting(LLM_API_KEY_SETTING_KEY));
    if (nextUrl && nextUrl !== existingUrl && hasExistingSecret && input.llm.apiKey === undefined) {
      return fail(
        "URL_SWAP_REQUIRES_NEW_SECRET",
        "修改已配置密钥的 llm.baseURL 时，必须同时提供新的明文 llm.apiKey 或传空字符串清除旧密钥。",
        { details: { field: "llm.baseURL" } },
      );
    }
  }

  if (input.prowlarr?.baseURL !== undefined) {
    const nextUrl = input.prowlarr.baseURL.trim();
    const existingProwlarr = await getProwlarrConfig(scoped);
    const existingUrl = (existingProwlarr.baseURL ?? "").trim();
    const hasExistingSecret = isNonBlank(existingProwlarr.apiKey);
    if (nextUrl && nextUrl !== existingUrl && hasExistingSecret && input.prowlarr.apiKey === undefined) {
      return fail(
        "URL_SWAP_REQUIRES_NEW_SECRET",
        "修改已配置密钥的 prowlarr.baseURL 时，必须同时提供新的明文 prowlarr.apiKey 或传空字符串清除旧密钥。",
        { details: { field: "prowlarr.baseURL" } },
      );
    }
  }

  if (input.jev?.baseUrl !== undefined) {
    const nextUrl = input.jev.baseUrl.trim();
    const existingJev = await getJevConfig(scoped);
    const existingUrl = existingJev.baseUrl.trim();
    const hasExistingSecret = isNonBlank(existingJev.apiKey);
    if (nextUrl && nextUrl !== existingUrl && hasExistingSecret && input.jev.apiKey === undefined) {
      return fail(
        "URL_SWAP_REQUIRES_NEW_SECRET",
        "修改已配置密钥的 jev.baseUrl 时，必须同时提供新的明文 jev.apiKey 或传空字符串清除旧密钥。",
        { details: { field: "jev.baseUrl" } },
      );
    }
  }

  if (input.mediaServers?.embyUrl !== undefined) {
    const nextUrl = input.mediaServers.embyUrl.trim();
    const existingUrl = (await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.embyUrl))?.trim() ?? "";
    const hasExistingSecret = isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.embyApiKey));
    if (nextUrl && nextUrl !== existingUrl && hasExistingSecret && input.mediaServers.embyApiKey === undefined) {
      return fail(
        "URL_SWAP_REQUIRES_NEW_SECRET",
        "修改已配置密钥的 embyUrl 时，必须同时提供新的明文 embyApiKey 或传空字符串清除旧密钥。",
        { details: { field: "mediaServers.embyUrl" } },
      );
    }
  }

  if (input.mediaServers?.jellyfinUrl !== undefined) {
    const nextUrl = input.mediaServers.jellyfinUrl.trim();
    const existingUrl = (await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinUrl))?.trim() ?? "";
    const hasExistingSecret = isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey));
    if (
      nextUrl &&
      nextUrl !== existingUrl &&
      hasExistingSecret &&
      input.mediaServers.jellyfinApiKey === undefined
    ) {
      return fail(
        "URL_SWAP_REQUIRES_NEW_SECRET",
        "修改已配置密钥的 jellyfinUrl 时，必须同时提供新的明文 jellyfinApiKey 或传空字符串清除旧密钥。",
        { details: { field: "mediaServers.jellyfinUrl" } },
      );
    }
  }

  if (input.mediaServers?.plexUrl !== undefined) {
    const nextUrl = input.mediaServers.plexUrl.trim();
    const existingUrl = (await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.plexUrl))?.trim() ?? "";
    const hasExistingSecret = isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.plexToken));
    if (nextUrl && nextUrl !== existingUrl && hasExistingSecret && input.mediaServers.plexToken === undefined) {
      return fail(
        "URL_SWAP_REQUIRES_NEW_SECRET",
        "修改已配置密钥的 plexUrl 时，必须同时提供新的明文 plexToken 或传空字符串清除旧密钥。",
        { details: { field: "mediaServers.plexUrl" } },
      );
    }
  }

  // Guardrail 3: Overwrite confirmation required when modifying/clearing an already-configured service.
  const configuredServices: string[] = [];
  if (input.llm !== undefined) {
    const [u, m, k] = await Promise.all([
      scoped.getSetting(LLM_BASE_URL_SETTING_KEY),
      scoped.getSetting(LLM_MODEL_ID_SETTING_KEY),
      scoped.getSetting(LLM_API_KEY_SETTING_KEY),
    ]);
    if (isNonBlank(u) || isNonBlank(m) || isNonBlank(k)) configuredServices.push("llm");
  }
  if (input.pansouBaseUrl !== undefined && isNonBlank(await scoped.getSetting(PANSOU_BASE_URL_SETTING_KEY))) {
    configuredServices.push("pansouBaseUrl");
  }
  if (input.prowlarr !== undefined) {
    const cfg = await getProwlarrConfig(scoped);
    if (isNonBlank(cfg.baseURL) || isNonBlank(cfg.apiKey)) configuredServices.push("prowlarr");
  }
  if (input.haisou !== undefined && isNonBlank(await getHaisouApiKey(scoped))) {
    configuredServices.push("haisou");
  }
  if (input.jev !== undefined) {
    const [ownUrl, jevKey] = await Promise.all([
      getJevBaseUrlOverride(accountId, repo),
      scoped.getSetting(JEV_API_KEY_SETTING_KEY),
    ]);
    if (isNonBlank(ownUrl) || isNonBlank(jevKey)) configuredServices.push("jev");
  }
  if (input.tmdbApiKey !== undefined && isNonBlank(await scoped.getSetting(TMDB_API_KEY_SETTING_KEY))) {
    configuredServices.push("tmdbApiKey");
  }
  if (input.assrtToken !== undefined && isNonBlank(await getAssrtToken(scoped))) {
    configuredServices.push("assrtToken");
  }
  if (input.push !== undefined) {
    const pushCheckMap: Array<[unknown, string, string]> = [
      [input.push.bark, "push_bark", "push.bark"],
      [input.push.serverchan, "push_serverchan", "push.serverchan"],
      [input.push.wecom, "push_wecom", "push.wecom"],
      [input.push.webhook, "push_webhook", "push.webhook"],
    ];
    for (const [val, settingKey, label] of pushCheckMap) {
      if (val !== undefined && isNonBlank(await scoped.getSetting(settingKey))) {
        configuredServices.push(label);
      }
    }
  }
  if (input.mediaServers !== undefined) {
    const ms = input.mediaServers;
    if (
      (ms.embyUrl !== undefined || ms.embyApiKey !== undefined) &&
      (isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.embyUrl)) ||
        isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.embyApiKey)))
    ) {
      configuredServices.push("mediaServers.emby");
    }
    if (
      (ms.jellyfinUrl !== undefined || ms.jellyfinApiKey !== undefined) &&
      (isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinUrl)) ||
        isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey)))
    ) {
      configuredServices.push("mediaServers.jellyfin");
    }
    if (
      (ms.plexUrl !== undefined || ms.plexToken !== undefined) &&
      (isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.plexUrl)) ||
        isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.plexToken)))
    ) {
      configuredServices.push("mediaServers.plex");
    }
    if (ms.webhookUrl !== undefined && isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.webhookUrl))) {
      configuredServices.push("mediaServers.webhook");
    }
    if (ms.delaySeconds !== undefined && isNonBlank(await scoped.getSetting(MEDIA_SERVER_SETTING_KEYS.delaySeconds))) {
      configuredServices.push("mediaServers.delaySeconds");
    }
  }

  if (configuredServices.length > 0 && !(input.overwriteExisting === true && input.confirm === true)) {
    return fail(
      "OVERWRITE_CONFIRMATION_REQUIRED",
      `以下服务已存在配置（${configuredServices.join(", ")}），覆盖或清除需要同时传 overwriteExisting: true 与 confirm: true。`,
      {
        remediation: "请向用户确认要覆盖的服务后，传 overwriteExisting: true 和 confirm: true 重试。",
        details: { configuredServices },
      },
    );
  }

  // Validate mediaServers upfront before performing any writes.
  const mediaServerWrites: Array<[string, string, string]> = [];
  if (input.mediaServers) {
    const ms = input.mediaServers;
    const urlChecks: Array<[string | undefined, string, string, boolean]> = [
      [ms.embyUrl, MEDIA_SERVER_SETTING_KEYS.embyUrl, "Emby 地址", false],
      [ms.jellyfinUrl, MEDIA_SERVER_SETTING_KEYS.jellyfinUrl, "Jellyfin 地址", false],
      [ms.plexUrl, MEDIA_SERVER_SETTING_KEYS.plexUrl, "Plex 地址", false],
      [ms.webhookUrl, MEDIA_SERVER_SETTING_KEYS.webhookUrl, "入库 Webhook", true],
    ];
    for (const [raw, settingKey, label, allowQuery] of urlChecks) {
      if (raw === undefined) continue;
      const trimmed = raw.trim();
      if (!trimmed) {
        mediaServerWrites.push([settingKey, "", label]);
        continue;
      }
      const checked = validateSafeMediaServerEndpointUrl(trimmed, label, allowQuery);
      if (!checked.ok) {
        return fail("VALIDATION_ERROR", checked.message);
      }
      mediaServerWrites.push([settingKey, checked.url, label]);
    }

    const checkPair = async (
      nextUrl: string | undefined,
      typedSecret: string | undefined,
      secretKey: string,
      serverLabel: string,
    ): Promise<string | null> => {
      if (nextUrl === undefined) return null;
      const cleanUrl = nextUrl.trim();
      if (!cleanUrl) return null;
      if (typedSecret?.trim()) return null;
      const existingSecret = (await scoped.getSetting(secretKey))?.trim();
      if (!existingSecret) {
        return `${serverLabel} 需要同时填写密钥 / Token`;
      }
      return null;
    };

    const pairError =
      (await checkPair(ms.embyUrl, ms.embyApiKey, MEDIA_SERVER_SETTING_KEYS.embyApiKey, "Emby")) ??
      (await checkPair(
        ms.jellyfinUrl,
        ms.jellyfinApiKey,
        MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey,
        "Jellyfin",
      )) ??
      (await checkPair(ms.plexUrl, ms.plexToken, MEDIA_SERVER_SETTING_KEYS.plexToken, "Plex"));
    if (pairError) {
      return fail("VALIDATION_ERROR", pairError);
    }

    if (
      ms.delaySeconds !== undefined &&
      (!Number.isFinite(ms.delaySeconds) ||
        ms.delaySeconds < 0 ||
        ms.delaySeconds > MAX_MEDIA_SERVER_DELAY_SECONDS)
    ) {
      return fail(
        "VALIDATION_ERROR",
        `刷新延迟需在 0 到 ${MAX_MEDIA_SERVER_DELAY_SECONDS} 秒之间`,
      );
    }
  }

  const configPatch: AgentConfigWriteInput = {
    ...(input.llm !== undefined ? { llm: input.llm } : {}),
    ...(input.pansouBaseUrl !== undefined ? { pansouBaseUrl: input.pansouBaseUrl } : {}),
    ...(input.prowlarr !== undefined ? { prowlarr: input.prowlarr } : {}),
    ...(input.haisou !== undefined ? { haisou: input.haisou } : {}),
    ...(input.jev !== undefined ? { jev: input.jev } : {}),
    ...(input.tmdbApiKey !== undefined ? { tmdbApiKey: input.tmdbApiKey } : {}),
    ...(input.assrtToken !== undefined ? { assrtToken: input.assrtToken } : {}),
    ...(input.push !== undefined ? { push: input.push } : {}),
  };

  const updated: string[] = [];
  if (Object.keys(configPatch).length > 0) {
    const res = await writeAgentConfig(accountId, configPatch);
    if (!res.ok) {
      return fail("VALIDATION_ERROR", res.message, { details: { field: res.field } });
    }
    updated.push(...res.updated);
  }

  if (input.mediaServers) {
    const ms = input.mediaServers;
    for (const [settingKey, val] of mediaServerWrites) {
      await repo.setAccountSetting(accountId, settingKey, val);
    }
    if (ms.embyUrl !== undefined && !ms.embyUrl.trim()) {
      await repo.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.embyApiKey, "");
    } else if (ms.embyApiKey !== undefined) {
      await repo.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.embyApiKey, ms.embyApiKey.trim());
    }
    if (ms.jellyfinUrl !== undefined && !ms.jellyfinUrl.trim()) {
      await repo.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey, "");
    } else if (ms.jellyfinApiKey !== undefined) {
      await repo.setAccountSetting(
        accountId,
        MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey,
        ms.jellyfinApiKey.trim(),
      );
    }
    if (ms.plexUrl !== undefined && !ms.plexUrl.trim()) {
      await repo.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.plexToken, "");
    } else if (ms.plexToken !== undefined) {
      await repo.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.plexToken, ms.plexToken.trim());
    }
    if (ms.delaySeconds !== undefined) {
      const sec = parseMediaServerDelaySeconds(String(ms.delaySeconds));
      await repo.setAccountSetting(accountId, MEDIA_SERVER_SETTING_KEYS.delaySeconds, String(sec));
    }
    updated.push("mediaServers");
  }

  if (updated.length === 0) {
    return fail("VALIDATION_ERROR", "未提供任何要更新的端点或密钥配置。");
  }

  return ok({ updated }, `已更新服务端点配置：${updated.join(", ")}。`);
}

export type AdminDestructiveActionInput =
  | {
      action: "untrack_title";
      tmdbId: number;
      mediaType: MediaType;
      seasonNumber?: number;
      storageId?: string;
      confirm: boolean;
    }
  | {
      action: "unbind_drive";
      storageId: string;
      confirm: boolean;
    }
  | {
      action: "regenerate_virtual_emby_token";
      confirm: boolean;
    }
  | {
      action: "start_docker_update";
      tag?: string;
      confirm: boolean;
    };

export async function adminDestructiveActionService(
  accountId: string,
  input: AdminDestructiveActionInput,
): Promise<ServiceResult<Record<string, unknown>>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const repo = getWorkflowRepository();
  const adminStatus = await getMcpAdminStatus(repo);
  if (!adminStatus.enabled) {
    return fail(
      "ADMIN_DISABLED",
      "mcp:admin 当前处于关闭或已过期状态，拒绝执行破坏性管理操作。",
      { remediation: "请在 Web 设置页开启 mcp:admin（临时 15 分钟或常开）后重试。" },
    );
  }

  if (input.confirm !== true) {
    return fail(
      "CONFIRMATION_REQUIRED",
      "此操作属于高危/破坏性操作，必须传 confirm: true 明确确认。",
      { remediation: "请先向用户确认后传 confirm: true 重试。" },
    );
  }

  switch (input.action) {
    case "untrack_title": {
      const tmdbId = parsePositiveIntId(input.tmdbId);
      if (!tmdbId) {
        return fail("VALIDATION_ERROR", "tmdbId 必须是正整数。");
      }
      const mediaKind = normalizeAcquisitionMediaType(input.mediaType);
      if (!mediaKind) {
        return fail("VALIDATION_ERROR", "mediaType 仅支持 movie、tv 或 anime。");
      }
      if (
        input.seasonNumber !== undefined &&
        (typeof input.seasonNumber !== "number" ||
          !Number.isSafeInteger(input.seasonNumber) ||
          input.seasonNumber < 1)
      ) {
        return fail("VALIDATION_ERROR", "seasonNumber 必须是大于等于 1 的整数。");
      }
      const storageId = normalizeStorageIdParam(input.storageId);
      try {
        const res = await untrackTrackedTitle(
          tmdbId,
          storageId,
          mediaKind,
          input.seasonNumber,
          accountId,
        );
        if (res.status === "in_flight") {
          return fail("IN_FLIGHT_CONFLICT", "获取或换源任务正在进行中，完成后再取消追踪。");
        }
        if (res.status === "not_found") {
          return fail("NOT_FOUND", "该作品未在当前工作区追踪。");
        }
        return ok(
          { action: input.action, tmdbId, mediaKind, removedSeasons: res.removedSeasons },
          `已取消追踪（移除 ${res.removedSeasons} 条季记录，网盘文件已保留）。`,
        );
      } catch (error) {
        if (isWorkspaceNotFoundError(error)) {
          return fail("NOT_FOUND", `未找到工作区网盘：${storageId ?? ""}`);
        }
        throw error;
      }
    }

    case "unbind_drive": {
      const storageId = normalizeStorageIdParam(input.storageId);
      if (!storageId) {
        return fail("VALIDATION_ERROR", "unbind_drive 需要提供 storageId。");
      }
      const result = await repo.tryUnbindConnectedStorage(accountId, storageId);
      if (!result.ok) {
        if (result.reason === "active_runs") {
          return fail(
            "IN_FLIGHT_CONFLICT",
            "该网盘还有获取任务在进行，完成或取消后再解绑。",
          );
        }
        return fail("NOT_FOUND", "未找到该网盘连接或无权操作。");
      }
      if (result.storage.provider === "pan115") {
        await clearPan115GlobalMirrorForUnboundDrive(result.storage.providerUid, repo);
      }
      return ok(
        {
          action: input.action,
          storageId,
          provider: result.storage.provider,
          providerUid: result.storage.providerUid,
        },
        `已解绑网盘 ${result.storage.provider}（${storageId}），追踪记录已保留。`,
      );
    }

    case "regenerate_virtual_emby_token": {
      const token = await regenerateVirtualEmbyToken(repo, accountId);
      return ok(
        { action: input.action, token },
        "已重新生成虚拟 Emby 访问令牌，旧令牌已立即失效。",
      );
    }

    case "start_docker_update": {
      if (resolveIsDesktop()) {
        return fail(
          "UNSUPPORTED_IN_DESKTOP",
          "桌面版不支持 Docker 容器一键更新，请前往 GitHub Releases 下载新版本安装包。",
        );
      }
      if (!(await isOwnerAccount(repo, accountId))) {
        return fail("ADMIN_DISABLED", "只有站主可以发起容器更新。");
      }
      const offered = (await loadUpdateView()).available?.tag;
      if (!offered) {
        return fail("NOT_FOUND", "当前没有可更新的发布版本。");
      }
      if (input.tag && input.tag.trim() !== offered) {
        return fail("VALIDATION_ERROR", `目标版本 ${input.tag} 不是当前最新可更新版本 ${offered}。`);
      }
      const res = await requestUpdate(offered);
      if (!res.ok) {
        if (res.reason === "busy") {
          return fail("IN_FLIGHT_CONFLICT", "容器已经在更新中。");
        }
        const reasonMessages: Record<Exclude<typeof res.reason, "busy">, string> = {
          no_updater: "未检测到 updater 服务，需要先完成一次手动升级。",
          needs_recovery: "上次更新回退未成功，请先在部署目录运行 ./scripts/deploy.sh 恢复。",
          serving_unknown: "部署目录被手动修改过，请先运行 ./scripts/deploy.sh。",
          bad_tag: "目标版本标签无效，请刷新更新视图后再试。",
          unreachable: "连不上更新助手，请稍后再试。",
        };
        return fail("INTERNAL_ERROR", reasonMessages[res.reason], { details: { reason: res.reason } });
      }
      await repo.setSetting(AUTO_UPDATE_FAIL_STREAK_SETTING_KEY, "").catch(() => undefined);
      return ok(
        { action: input.action, tag: offered },
        `已开始更新至 ${offered}。`,
      );
    }

    default:
      return fail(
        "VALIDATION_ERROR",
        `不支持的高危管理操作：${String((input as { action?: unknown }).action)}`,
      );
  }
}
