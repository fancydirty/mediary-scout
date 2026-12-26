import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS_TAB,
  OBSERVED_SETTINGS_TABS,
  SETTINGS_TABS,
  isSettingsTabSelectedInUrl,
  isViewerUnavailableHash,
  resolveSettingsTab,
  settingsTabQuery,
  visibleSettingsTabs,
} from "./settings-tabs-model";

describe("resolveSettingsTab", () => {
  it("已知 tab 原样返回", () => {
    expect(resolveSettingsTab("playback", false)).toBe("playback");
    expect(resolveSettingsTab("patrol", false)).toBe("patrol");
    expect(resolveSettingsTab("services", false)).toBe("drives");
    expect(resolveSettingsTab("services", true, "#llm")).toBe("cue");
    expect(resolveSettingsTab("cue", false)).toBe("cue");
  });

  it("已退休 preferences/account/remote 书签安全回落到默认 drives", () => {
    expect(resolveSettingsTab("preferences", false)).toBe("drives");
    expect(resolveSettingsTab("account", true)).toBe("drives");
    expect(resolveSettingsTab("remote", true)).toBe("drives");
  });

  it("未知/缺失 → 默认 drives", () => {
    expect(resolveSettingsTab(null, false)).toBe(DEFAULT_SETTINGS_TAB);
    expect(resolveSettingsTab(undefined, false)).toBe("drives");
    expect(resolveSettingsTab("nonsense", false)).toBe("drives");
  });

  it("访问密码锚点映射到系统与更新 tab", () => {
    for (const anchor of ["#tailnet", "#opentunnel", "#reverse-proxy", "#remote-access"]) expect(resolveSettingsTab("playback", {update:true}, anchor)).toBe("update");
    expect(resolveSettingsTab(null, { update: true }, "#access-password")).toBe("update");
    expect(resolveSettingsTab(null, {}, "#access-password")).toBe("drives");
  });

  it.each([
    ["#access-password", "update"], ["#llm", "cue"], ["#companion-channels", "cue"], ["#virtual-emby", "playback"],
    ["#sources", "drives"], ["#source-list", "drives"], ["#subtitle-sources", "drives"],
    ["#drive-sto_1", "drives"], ["#remote-access", "update"],
  ])("resolves %s with a bare URL, legacy services or a stale tab", (hash, tab) => {
    for (const param of [null, "services", "patrol"]) {
      expect(resolveSettingsTab(param, { update: true }, hash)).toBe(tab);
    }
  });
});

describe("settingsTabQuery", () => {
  it("写 tab 且保留既有参数（w 工作区）", () => {
    expect(settingsTabQuery(new URLSearchParams("w=abc"), "patrol")).toBe("tab=patrol&w=abc");
  });
  it("writes a sync deep link while preserving workspace context", () => {
    expect(settingsTabQuery(new URLSearchParams("tab=update&w=abc"), "sync")).toBe("tab=sync&w=abc");
  });
  it("默认 tab 时删掉 tab 参数保持 URL 干净", () => {
    expect(settingsTabQuery(new URLSearchParams("tab=patrol&w=abc"), "drives")).toBe("w=abc");
  });
  it("leaves an explicit diagnostic request behind when changing sections", () => {
    expect(settingsTabQuery(new URLSearchParams("tab=drives&w=abc&check=sources"), "playback")).toBe("tab=playback&w=abc");
  });
});

describe("update tab", () => {
  it("is listed after 自动追更", () => {
    const ids = SETTINGS_TABS.map((tab) => tab.id);
    expect(ids.indexOf("update")).toBe(ids.indexOf("patrol") + 1);
  });
  it("is observed: a deep link falls back to drives until its slot renders", () => {
    expect(resolveSettingsTab("update", {})).toBe("drives");
    expect(resolveSettingsTab("update", { update: true })).toBe("update");
  });
});

describe("sync tab", () => {
  it("fails closed until sync content streams, independently of update", () => {
    expect(resolveSettingsTab("sync", {})).toBe("drives");
    expect(resolveSettingsTab("sync", { sync: false, update: true })).toBe("drives");
    expect(resolveSettingsTab("sync", { sync: true })).toBe("sync");
    expect(resolveSettingsTab("sync", true)).toBe("drives");
    expect(resolveSettingsTab("update", { sync: true })).toBe("drives");
  });
});

describe("SETTINGS_TABS", () => {
  it("groups source settings with drives and model settings with Cue", () => {
    expect(SETTINGS_TABS.map(tab => tab.id)).toEqual(["drives", "playback", "sync", "cue", "patrol", "update"]);
    expect(SETTINGS_TABS.map(tab => tab.label)).toEqual(["网盘与片源", "播放", "多端同步", "影伴与模型", "自动追更", "系统与更新"]);
  });

  it("shows local controls only to a viewer and routes stale administration bookmarks to devices", () => {
    const all = { sync: true, update: true };
    expect(visibleSettingsTabs(all, true).map(t => t.id)).toEqual(["playback", "sync", "cue", "update"]);
    expect(visibleSettingsTabs(all, true).map(t => t.label)).toEqual(["播放", "多端同步", "影伴与隐私", "系统与更新"]);
    expect(resolveSettingsTab(null, all, undefined, true)).toBe("playback");
    for (const hash of ["#llm", "#companion-channels", "#sources", "#source-list", "#subtitle-sources", "#drive-x", "#virtual-emby", "#tailnet", "#remote-access", "#access-password"]) {
      expect(resolveSettingsTab("services", all, hash, true), hash).toBe("sync");
      expect(resolveSettingsTab(null, {}, hash, true), hash).toBe("playback");
    }
    for (const tab of ["drives", "patrol", "services"]) expect(resolveSettingsTab(tab, all, undefined, true)).toBe("sync");
    expect(resolveSettingsTab("update", {}, undefined, true)).toBe("playback");
  });

  it("identifies viewer-unavailable fragments to skip idle MutationObservers", () => {
    for (const hash of ["#llm", "#companion-channels", "#remote-access", "#tailnet", "#opentunnel", "#reverse-proxy", "#access-password", "#virtual-emby", "#sources", "#source-list", "#subtitle-sources", "#drive-123"]) {
      expect(isViewerUnavailableHash(hash), hash).toBe(true);
    }
    for (const hash of ["#mediary-sync", "#sync-pass", "#system-update", "#playback-speed", undefined]) {
      expect(isViewerUnavailableHash(hash), String(hash)).toBe(false);
    }
  });
  it("仅观察 sync 和 update tab 是否有内容", () => {
    expect([...OBSERVED_SETTINGS_TABS]).toEqual(["sync", "update"]);
  });
  it("resolves #system-update directly to the update tab when visible", () => {
    expect(resolveSettingsTab(null, { update: true }, "#system-update")).toBe("update");
    expect(resolveSettingsTab(null, {}, "#system-update")).toBe("drives");
  });
  it("only skips tab navigation when the live URL already represents the selected tab with no hash or check=sources", () => {
    expect(isSettingsTabSelectedInUrl(new URLSearchParams(""), "drives", "")).toBe(true);
    expect(isSettingsTabSelectedInUrl(new URLSearchParams("tab=sync"), "drives", "")).toBe(false);
    expect(isSettingsTabSelectedInUrl(new URLSearchParams("check=sources"), "drives", "")).toBe(false);
    expect(isSettingsTabSelectedInUrl(new URLSearchParams("tab=drives"), "drives", "")).toBe(false);
    expect(isSettingsTabSelectedInUrl(new URLSearchParams(""), "drives", "#sources")).toBe(false);
    expect(isSettingsTabSelectedInUrl(new URLSearchParams("tab=cue"), "cue", "")).toBe(true);
    expect(isSettingsTabSelectedInUrl(new URLSearchParams("tab=sync"), "playback", "", true)).toBe(false);
    expect(isSettingsTabSelectedInUrl(new URLSearchParams(""), "playback", "", true)).toBe(true);
  });
});
