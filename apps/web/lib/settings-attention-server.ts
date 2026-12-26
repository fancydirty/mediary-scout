import { settingsDriveId, settingsDriveLabel } from "./settings-drive";
import { connectorLabel } from "./service-status";
import {
  getStorageBrand,
  isRegisteredStorageProvider,
  llmConfigError,
  resolveWorkspaceFromParam,
  type WorkflowRepository,
} from "@media-track/workflow";
import { canManageCinema } from "./sync/access";
import { drivePolicy, objectValue, DRIVE_MODES_KEY, type DriveModes } from "./sync/drive-policy";
import { listConnectorsForUi } from "./connector-registry";
import { isDemoMode } from "./demo-mode";
import { loadUpdateView } from "./update-view-server";
import {
  ATTENTION_DISMISSED_KEY,
  ATTENTION_SEEN_AT_KEY,
  ATTENTION_STATE_SINCE_KEY,
  applySettingsAttentionState,
  buildSettingsAttentionItems,
  isAttentionItemId,
  parseAttentionTimeMap,
  type SettingsAttentionSummary,
} from "./settings-attention";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  getWorkflowRepository,
  resolveAgentModelConfig,
  UNAUTHENTICATED_ACCOUNT_ID,
} from "./workflow-runtime";

function brandLabel(provider: string): string {
  try {
    return getStorageBrand(provider).label;
  } catch {
    return provider;
  }
}

/** update_available is an instance-level signal (BUILD_COMMIT vs remote main):
 *  multi-user shows it to the owner only; single-user is the implicit owner. */
async function resolveIsOwner(
  repository: WorkflowRepository,
  accountId: string,
): Promise<boolean> {
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID) return false;
  void repository;
  return true;
}

/** Owner check for the current request's account (single-user = implicit owner). */
export async function resolveCurrentIsOwner(): Promise<boolean> {
  const repository = getWorkflowRepository();
  return resolveIsOwner(repository, await getCurrentAccountId());
}

/** Attention bookkeeping is per-account ONLY — read via getAccountSetting
 *  directly, never the global-fallback scoped settings. */
async function loadAttentionState(
  repository: WorkflowRepository,
  accountId: string,
): Promise<{ seenAt: string | null; dismissed: Record<string, string>; stateSince: Record<string, string> }> {
  const [seenRaw, dismissedRaw, stateSinceRaw] = await Promise.all([
    repository.getAccountSetting(accountId, ATTENTION_SEEN_AT_KEY),
    repository.getAccountSetting(accountId, ATTENTION_DISMISSED_KEY),
    repository.getAccountSetting(accountId, ATTENTION_STATE_SINCE_KEY),
  ]);
  const seenAt = seenRaw && Number.isFinite(Date.parse(seenRaw)) ? seenRaw : null;
  return {
    seenAt,
    dismissed: parseAttentionTimeMap(dismissedRaw),
    stateSince: parseAttentionTimeMap(stateSinceRaw),
  };
}

const MAX_DISMISSALS = 100;

/** Account-scoped attention items for Settings badge + Action Inbox.
 *  Resolves account + drives once; optional `w` preserves workspace on deep-links. */
export async function loadSettingsAttentionSummary(options?: {
  w?: string | null;
}): Promise<SettingsAttentionSummary> {
  if (isDemoMode()) {
    return { count: 0, severity: null, items: [] };
  }

  const accountId = await getCurrentAccountId();
  const repository = getWorkflowRepository();
  const drives = await repository.listConnectedStorages(accountId);
  const requested = drives.find(d => d.id === options?.w);
  const workspace = resolveWorkspaceFromParam(
    drives.filter(d => isRegisteredStorageProvider(d.provider)).map(d => ({ createdAt: d.createdAt, id: settingsDriveId(d.id, d.providerUid) })),
    requested ? settingsDriveId(requested.id, requested.providerUid) : options?.w ?? undefined,
  );

  const manager = await canManageCinema(accountId, repository);
  const [llm, isOwner, connectors, modes] = await Promise.all([
    manager ? resolveAgentModelConfig(getAccountScopedSettings(accountId)) : null,
    resolveIsOwner(repository, accountId),
    manager ? listConnectorsForUi(repository, accountId) : [],
    manager ? null : repository.getAccountSetting(accountId, DRIVE_MODES_KEY),
  ]);
  const localModes = objectValue(modes) as DriveModes;
  // update_available 只对站主存在（见 buildSettingsAttentionItems 的 isOwner
  // 门控），所以非站主不该付这份代价。徽章每 8s 轮询：传 updaterStatus:false 跳过
  // 更新助手往返，只问发布视图有没有更新的发行版。桌面也算——loadUpdateView 在桌面
  // 走桌面发布源，有新安装包时同样给 available，徽章点进「更新」tab 下载。
  const view = isOwner ? await loadUpdateView({ updaterStatus: false }) : null;
  const availableUpdate = view?.available
    ? { tag: view.available.tag, commit: view.available.commit, currentLabel: view.current.label }
    : null;

  const items = buildSettingsAttentionItems({
    demo: false,
    isOwner,
    viewer: !manager,
    drives: drives.filter(d => manager || drivePolicy(d, localModes).credentialMode === "local_override").map((drive) => ({
      id: settingsDriveId(drive.id, drive.providerUid),
      provider: drive.provider,
      label: settingsDriveLabel(drive.label, drive.providerUid),
      status: drive.status,
    })),
    brandLabel,
    llmConfigured: !llm || llmConfigError(llm) === null,
    faultedConnectors: connectors.filter((item) => item.enabled && [item.lastHealth, item.lastProbe, item.lastSubtitleSearch, item.lastSubtitleFetch].some(h => h?.status === "fault"))
      .map((item) => ({ id: item.id, name: item.manifest.name, issue: connectorLabel(item).label })),
    availableUpdate,
    ...(workspace.activeStorageId ? { activeStorageId: workspace.activeStorageId } : {}),
  });

  // The unauthenticated sentinel must never grow account_settings rows.
  const tracked = accountId !== UNAUTHENTICATED_ACCOUNT_ID;
  const state = tracked
    ? await loadAttentionState(repository, accountId)
    : { seenAt: null, dismissed: {}, stateSince: {} };
  const resolved = applySettingsAttentionState({
    items,
    ...state,
    now: new Date().toISOString(),
  });
  if (tracked && resolved.stateSinceChanged) {
    try {
      await repository.setAccountSetting(
        accountId,
        ATTENTION_STATE_SINCE_KEY,
        JSON.stringify(resolved.nextStateSince),
      );
    } catch {
      // Badge poll must not die on a write hiccup; next read re-derives.
    }
  }
  return { count: resolved.count, severity: resolved.severity, items: resolved.items };
}

/** The user opened Settings: badge counts only items created AFTER this call.
 *  Called by the settings page section AFTER loadSettingsAttentionSummary, so
 *  anything first sighted during THAT render gets createdAt <= seen_at and can
 *  never badge the page it was already shown on. */
export async function markSettingsAttentionSeen(
  now: string = new Date().toISOString(),
): Promise<void> {
  if (isDemoMode()) return;
  const accountId = await getCurrentAccountId();
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID) return;
  try {
    await getWorkflowRepository().setAccountSetting(accountId, ATTENTION_SEEN_AT_KEY, now);
  } catch {
    // Best-effort: a lost write just means the badge survives one more sweep.
  }
}

/** Per-item dismiss with memory. Records the dismissal time; read-time filtering
 *  (applySettingsAttentionState) makes it apply only to the current occurrence. */
export async function dismissSettingsAttentionItem(
  accountId: string,
  id: string,
  now: string = new Date().toISOString(),
): Promise<void> {
  // 存储层自己把关，不指望调用方：路由现在会校验，但这个导出函数很容易被
  // 别处直接调用，届时任意键就会写进 account_settings。
  // 未认证哨兵绝不增行——与上面 markSettingsAttentionSeen 同一条不变式，
  // 这里此前漏了。
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID) return;
  if (!isAttentionItemId(id)) return;
  const repository = getWorkflowRepository();
  const dismissed = parseAttentionTimeMap(
    await repository.getAccountSetting(accountId, ATTENTION_DISMISSED_KEY),
  );
  dismissed[id] = now;
  // Bound growth: keep the most recent MAX_DISMISSALS entries.
  // 按数值时间戳排序：parseAttentionTimeMap 允许带时区偏移的合法 ISO 串，
  // 字典序会把「字符串大但实际更早」的条目误判成最新而留下它、丢掉真正最新的。
  const bounded = Object.fromEntries(
    Object.entries(dismissed)
      .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))
      .slice(0, MAX_DISMISSALS),
  );
  await repository.setAccountSetting(
    accountId,
    ATTENTION_DISMISSED_KEY,
    JSON.stringify(bounded),
  );
}
