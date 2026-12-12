/** 设置页 tab 的纯模型：id/标签/解析/URL 写回。UI 无关，node 环境可测。 */

export const SETTINGS_TABS = [
  { id: "drives", label: "网盘" },
  { id: "playback", label: "播放与直连" },
  { id: "sync", label: "多端同步" },
  { id: "services", label: "AI 与服务" },
  { id: "cue", label: "记忆与隐私" },
  { id: "patrol", label: "巡检与提醒" },
  { id: "update", label: "更新与安全" },
] as const;

export type SettingsTabId = (typeof SETTINGS_TABS)[number]["id"];

export const DEFAULT_SETTINGS_TAB: SettingsTabId = "drives";

const TAB_IDS = new Set<string>(SETTINGS_TABS.map((tab) => tab.id));

/**
 * Tabs whose visibility is NOT derivable client-side and is instead observed
 * from whether their slot actually streamed content (server-rendered `null`
 * → hide). See the MutationObserver in `settings-tabs.tsx` for why the flag
 * cannot simply be read from env at build time.
 *
 * Sync and update can render null, so the rail never exposes empty controls.
 */
export const OBSERVED_SETTINGS_TABS = ["sync", "update"] as const;

export type ObservedSettingsTabId = (typeof OBSERVED_SETTINGS_TABS)[number];

/** 受观察 tab 的可见性映射。缺省 = 不可见（fail-closed，与 tablist 保持一致）。 */
export type SettingsTabVisibility = Partial<Record<ObservedSettingsTabId, boolean>>;

/**
 * @param visible 受观察 tab 的可见性。布尔兼容值表示 update tab 可见。
 */
export function resolveSettingsTab(
  param: string | null | undefined,
  visible: SettingsTabVisibility | boolean,
  hash?: string,
): SettingsTabId {
  const visibility: SettingsTabVisibility =
    typeof visible === "boolean" ? { update: visible } : visible;
  const candidate = param && TAB_IDS.has(param) ? (param as SettingsTabId) : DEFAULT_SETTINGS_TAB;
  if (!param && hash === "#access-password") return visibility.update ? "update" : DEFAULT_SETTINGS_TAB;
  if (isObservedTab(candidate) && visibility[candidate] !== true) return DEFAULT_SETTINGS_TAB;
  return candidate;
}

function isObservedTab(tab: SettingsTabId): tab is ObservedSettingsTabId {
  return (OBSERVED_SETTINGS_TABS as readonly SettingsTabId[]).includes(tab);
}

/** 写回 URL query：保留其他参数（?w 工作区）；默认 tab 不留 tab 参数。 */
export function settingsTabQuery(current: URLSearchParams, tab: SettingsTabId): string {
  const next = new URLSearchParams(current);
  if (tab === DEFAULT_SETTINGS_TAB) next.delete("tab");
  else next.set("tab", tab);
  next.sort();
  return next.toString();
}
