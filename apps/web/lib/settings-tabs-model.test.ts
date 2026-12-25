import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS_TAB,
  OBSERVED_SETTINGS_TABS,
  SETTINGS_TABS,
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

  it("访问密码锚点映射到更新与安全 tab", () => {
    for (const anchor of ["#tailnet", "#remote-access"]) expect(resolveSettingsTab("playback", {update:true}, anchor)).toBe("update");
    expect(resolveSettingsTab(null, { update: true }, "#access-password")).toBe("update");
    expect(resolveSettingsTab(null, {}, "#access-password")).toBe("drives");
  });

  it.each([
    ["#llm", "cue"], ["#companion-channels", "cue"], ["#virtual-emby", "playback"],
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
  it("is listed after 追更与通知", () => {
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
    expect(SETTINGS_TABS.map(tab => tab.label)).toEqual(["网盘与片源", "播放", "设备与同步", "影伴与隐私", "追更与通知", "更新与安全"]);
  });

  it("shows local controls only to a viewer and routes stale administration bookmarks to devices", () => {
    const all = { sync: true, update: true };
    expect(visibleSettingsTabs(all, true).map(t => t.id)).toEqual(["playback", "sync", "cue", "update"]);
    expect(resolveSettingsTab(null, all, undefined, true)).toBe("playback");
    for (const tab of ["drives", "patrol", "services"]) expect(resolveSettingsTab(tab, all, undefined, true)).toBe("sync");
    expect(resolveSettingsTab("update", {}, undefined, true)).toBe("playback");
  });

  it("仅观察 sync 和 update tab 是否有内容", () => {
    expect([...OBSERVED_SETTINGS_TABS]).toEqual(["sync", "update"]);
  });
});
