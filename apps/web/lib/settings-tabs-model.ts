export const SETTINGS_TABS = [
  { id: "drives", label: "网盘与片源" },
  { id: "playback", label: "播放" },
  { id: "sync", label: "多端同步" },
  { id: "cue", label: "影伴与模型" },
  { id: "patrol", label: "自动追更" },
  { id: "update", label: "系统与更新" },
] as const;

export type SettingsTabId = (typeof SETTINGS_TABS)[number]["id"];
export const DEFAULT_SETTINGS_TAB: SettingsTabId = "drives";
export const OBSERVED_SETTINGS_TABS = ["sync", "update"] as const;
export type ObservedSettingsTabId = (typeof OBSERVED_SETTINGS_TABS)[number];
export type SettingsTabVisibility = Partial<Record<ObservedSettingsTabId, boolean>>;

export function visibleSettingsTabs(visibility: SettingsTabVisibility, viewer = false) {
  return SETTINGS_TABS.filter(({ id }) => {
    if (id === "sync" || id === "update") return !!visibility[id];
    return !viewer || (id !== "drives" && id !== "patrol");
  }).map(tab => viewer && tab.id === "cue" ? { ...tab, label: "影伴与隐私" } : tab);
}

const ACCESS_HASHES = new Set([
  "#remote-access",
  "#tailnet",
  "#opentunnel",
  "#reverse-proxy",
  "#access-password",
  "#diagnostics",
  "#export-diagnostics",
]);
const VIEWER_UNAVAILABLE_HASHES = new Set([
  ...ACCESS_HASHES, "#llm", "#companion-channels",
  "#virtual-emby", "#sources", "#source-list", "#subtitle-sources",
]);

export function isViewerUnavailableHash(hash: string | undefined): boolean {
  if (!hash) return false;
  return hash.startsWith("#drive-") || VIEWER_UNAVAILABLE_HASHES.has(hash);
}

/** Keep old bookmarks useful, including a direct link from a dropped drive. */
export function resolveSettingsTab(
  param: string | null | undefined,
  visible: SettingsTabVisibility | boolean,
  hash?: string,
  viewer = false,
): SettingsTabId {
  const visibility = typeof visible === "boolean" ? { update: visible } : visible;
  const tabs = visibleSettingsTabs(visibility, viewer);
  let requested: string | null | undefined;
  if (viewer && isViewerUnavailableHash(hash)) {
    return visibility.sync ? "sync" : "playback";
  }
  if (hash && ACCESS_HASHES.has(hash) || hash === "#system-update") {
    requested = "update";
  } else if (hash === "#mediary-sync" || hash === "#sync-pass" || hash === "#price" || hash === "#benefits" || hash === "#joining") {
    requested = "sync";
  } else if (hash === "#llm" || hash === "#companion-channels") {
    requested = "cue";
  } else if (hash === "#virtual-emby") {
    requested = "playback";
  } else if (param === "services" || hash === "#sources" || hash === "#source-list" ||
    hash === "#subtitle-sources" || hash?.startsWith("#drive-")) {
    requested = "drives";
  } else {
    requested = param;
  }
  if (viewer && (requested === "drives" || requested === "patrol")) return visibility.sync ? "sync" : "playback";
  return tabs.find(tab => tab.id === requested)?.id ?? (viewer ? "playback" : DEFAULT_SETTINGS_TAB);
}

export function isSettingsTabSelectedInUrl(
  current: URLSearchParams,
  tab: SettingsTabId,
  hash: string,
  viewer = false,
): boolean {
  if (hash || current.get("check") === "sources") return false;
  const param = current.get("tab");
  if (viewer) return param === tab || (param === null && tab === "playback");
  return tab === DEFAULT_SETTINGS_TAB ? param === null : param === tab;
}

export function settingsTabQuery(current: URLSearchParams, tab: SettingsTabId): string {
  const next = new URLSearchParams(current);
  if (next.get("check") === "sources") next.delete("check");
  if (tab === DEFAULT_SETTINGS_TAB) next.delete("tab");
  else next.set("tab", tab);
  next.sort();
  return next.toString();
}
