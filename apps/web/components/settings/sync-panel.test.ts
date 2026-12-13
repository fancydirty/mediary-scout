import { connection } from "next/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncDeviceView, SyncDrivePolicyItem, SyncGroupView, SyncOrderView, SyncPairingReveal, SyncStatusSnapshot } from "../../lib/sync-types";
import { initialDriveModes, mergeProbedStatus, pairingServerOrigin, setupCommand, submitSyncRequest, syncAfterActivation, SyncPairingBlock, SyncPanel } from "./sync-panel";
import { SyncSection } from "./sync-section";

const mocks = vi.hoisted(() => ({
  isDemoMode: vi.fn(),
  resolveCurrentIsOwner: vi.fn(),
  getSyncStatusSnapshot: vi.fn(),
}));
vi.mock("next/server", () => ({ connection: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/demo-mode", () => ({ isDemoMode: mocks.isDemoMode }));
vi.mock("../../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: mocks.resolveCurrentIsOwner }));
vi.mock("../../lib/sync", () => ({ getSyncStatusSnapshot: mocks.getSyncStatusSnapshot }));

const unpaired: SyncStatusSnapshot = {
  enabled: false, serverUrl: "https://sync.example.test", defaultServerUrl: "https://sync.example.test", isCustomServerUrl: false,
  deviceId: "", deviceLabel: "", role: "primary", vaultId: null, maskedKey: null, cursor: 0,
  lastSyncAt: null, lastSyncResult: null, remoteQuota: null,
  patrolLease: { holderDeviceId: null, holderIsSelf: false, expiresAtMs: null, active: false }, drives: [],
};
const paired: SyncStatusSnapshot = {
  ...unpaired, enabled: true, vaultId: "internal-sync-identifier", maskedKey: "MS1-••••-QABC", deviceId: "nas1", deviceLabel: "家里 NAS",
  lastSyncAt: "2026-07-01T12:00:00.000Z",
  lastSyncResult: { ok: true, pulled: 8, pushed: 3, remainingConflicts: 0, at: "2026-07-01T12:00:00.000Z" },
  remoteQuota: { exists: true, recordCount: 320, maxRecords: 50_000, blobBytes: 2 * 1024 * 1024, maxBlobBytes: 512 * 1024 * 1024 },
  patrolLease: { holderDeviceId: "nas1", holderIsSelf: true, expiresAtMs: 1782908100000, active: true },
};
const reveal: SyncPairingReveal = {
  vaultId: paired.vaultId!, formattedKey: "MS1-FAKE-TEST-QABC", pairingUri: "mediary-sync://pair?v=1&k=FAKETEST",
  qrDataUrl: "data:image/png;base64,cXJjb2Rl", serverUrl: paired.serverUrl,
};

const driveProviders = ["pan115", "quark", "uc", "guangya", "tianyi", "pan123"];
const drives = driveProviders.map((provider): SyncDrivePolicyItem => ({
  storageId: `cs_${provider}`, provider, providerUid: `${provider}-uid`, label: "", status: "active", credentialMode: "synced",
  credentialModeExplicit: false, credentialEpoch: 1, singleSessionSensitive: provider === "pan123",
}));
const pan123 = { ...drives[5]!, label: "家庭盘" };
const singleSessionNotes = {
  synced: "123 云盘同一时间只允许一个登录会话：保持组内共用即可，请勿在其他设备上单独重复扫码。",
  local_override: "123 云盘现在推荐设为「组内共用」，由主处理设备统一执行，避免多端分别扫码互踢。",
};

const self: SyncDeviceView = {
  deviceId: paired.deviceId, label: paired.deviceLabel, platformKind: "server", role: "primary", isSelf: true,
  canAcquire: true, holdsPatrol: true, isPreferredExecutor: true, presence: "online", lastSeenAt: 1000, registered: true, evicted: false,
};
const peer = (deviceId: string, label: string, presence: SyncDeviceView["presence"], platformKind: SyncDeviceView["platformKind"]): SyncDeviceView => ({
  ...self, deviceId, label, presence, platformKind, role: "follower", isSelf: false, holdsPatrol: false, canAcquire: false, isPreferredExecutor: false,
});
const devices = [self, peer("pc", "书房电脑", "recent", "desktop"), peer("phone", "手机", "offline", "mobile"),
  peer("tablet", "平板", "online", "mobile"), peer("laptop", "", "unknown", "desktop")];
const fullGroup: SyncGroupView = { devices, liveCount: 5, maxDevices: 5, full: true, presenceSupported: true };
const evictionNotice = { kind: "evicted", byLabel: "书房电脑", at: "2026-07-01T12:00:00.000Z", quarantined: true } as const;
const evicted = { ...unpaired, deviceLabel: paired.deviceLabel, notice: evictionNotice };

const dispatched: SyncOrderView = { key: "order-1", title: "星际穿越", op: "track", state: "dispatched", executorLabel: "书房电脑", requestedByLabel: "手机", since: 1 };
const orders: SyncOrderView[] = [
  dispatched,
  { ...dispatched, key: "order-2", title: "沙丘", op: "replace", state: "waiting_for_device", executorLabel: null, message: "待设备重新联网。" },
  { ...dispatched, key: "order-3", title: "异形", state: "running" },
  { ...dispatched, key: "order-4", title: "登月第一人", state: "done" },
  { ...dispatched, key: "order-5", title: "银翼杀手", state: "failed" },
  { ...dispatched, key: "order-6", title: "降临", state: "cancelled" },
];

const renderPanel = (initialStatus: SyncStatusSnapshot) => renderToStaticMarkup(createElement(SyncPanel, { initialStatus }));
const renderJoin = (initialStatus: SyncStatusSnapshot) => renderToStaticMarkup(createElement(SyncPanel, { initialStatus, onBack: () => {} }));
const forbidden = /零知识|盲信箱|Vault|E2EE|巡检租约|轮换密钥|密文/i;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isDemoMode.mockReturnValue(false);
  mocks.resolveCurrentIsOwner.mockResolvedValue(true);
  mocks.getSyncStatusSnapshot.mockResolvedValue(paired);
});
afterEach(() => vi.unstubAllGlobals());

describe("SyncPanel", () => {
  it("renders the two unpaired paths and defaults new peers to follower", () => {
    const choices = renderPanel(unpaired);
    expect(choices).toContain("邀请其他设备");
    expect(choices).toContain("连接已有影院");
    expect(choices).not.toContain("邀请码或邀请链接");
    const html = renderJoin(unpaired);
    expect(html).toContain("邀请码或邀请链接");
    expect(html).toMatch(/<input\b[^>]*m2-secret-masked[^>]*type="text"[^>]*placeholder="邀请码（MS1-…）或邀请链接"/);
    expect(html).not.toContain('type="password"');
    expect(html).toContain('method="post"');
    expect(html).not.toContain('name="role"');
    expect(html).not.toContain("主处理设备");
    const fields = new FormData();
    fields.set("role", "primary");
    expect(setupCommand("pair", fields, "", "", reveal.formattedKey, {})).toMatchObject({ input: { role: "follower" } });
    expect(html).toMatch(/<details[^>]*>.*同步服务地址.*<input[^>]+aria-label="同步服务地址"[^>]+type="url"[^>]+value="https:\/\/sync\.example\.test"/);
    expect(html).not.toContain("立即同步");
  });

  it("defaults every drive to group sharing and preserves a saved local-only choice", () => {
    const defaults = initialDriveModes(drives);
    expect(defaults).toEqual({ cs_pan115: "synced", cs_quark: "synced", cs_uc: "synced", cs_guangya: "synced", cs_tianyi: "synced", cs_pan123: "synced" });
    const html = renderJoin({ ...unpaired, drives });
    expect(html).toContain('name="confirmMerge"');
    expect(html).toMatch(/<input[^>]*required=""[^>]*name="confirmMerge"|<input[^>]*name="confirmMerge"[^>]*required=""/);
    expect(html.indexOf(">网盘登录</h3>")).toBeLessThan(html.indexOf("合并并连接"));
    expect(html.match(/<option value="synced" selected="">组内共用<\/option>/g)).toHaveLength(6);
    expect(html).toContain(singleSessionNotes.synced);
    expect(html).not.toContain(singleSessionNotes.local_override);

    const localOnly = { ...pan123, credentialMode: "local_override", credentialModeExplicit: true } as const;
    expect(initialDriveModes([localOnly])).toEqual({ cs_pan123: "local_override" });
    const saved = renderJoin({ ...unpaired, drives: [localOnly] });
    expect(saved).toContain('aria-label="家庭盘：网盘登录方式"');
    expect(saved).toContain('<option value="local_override" selected="">仅本机登录</option>');
    expect(saved).toContain(singleSessionNotes.local_override);
    expect(saved).not.toContain(singleSessionNotes.synced);
  });

  it("includes the selected drive modes in both setup requests", async () => {
    const driveModes = { ...initialDriveModes(drives), cs_pan115: "local_override" as const };
    const fetch = vi.fn().mockImplementation(async () => Response.json({ ok: true, status: paired }));
    vi.stubGlobal("fetch", fetch);
    for (const path of ["enable", "pair"] as const) {
      const command = setupCommand(path, new FormData(), unpaired.serverUrl, unpaired.serverUrl, reveal.pairingUri, driveModes)!;
      await submitSyncRequest(command);
      expect(fetch).toHaveBeenLastCalledWith(`/api/sync/${path}`, expect.objectContaining({ body: JSON.stringify(command.input) }));
      expect(command.input).toMatchObject({ driveModes });
      if (path === "pair") expect(command.input).not.toHaveProperty("serverUrl");
    }
  });

  it("discloses the endpoint origin from a pairing link without displaying its secret or path", () => {
    const source = `${reveal.pairingUri}&s=${encodeURIComponent("https://sync.example.test:444/worker/path")}`;
    expect(pairingServerOrigin(source)).toBe("https://sync.example.test:444");
    expect(pairingServerOrigin(reveal.pairingUri)).toBeNull();
    expect(pairingServerOrigin(`${reveal.pairingUri}&s=javascript%3Aalert(1)`)).toBeNull();
  });

  it("shows initial sync as pending and surfaces its failure after activation", async () => {
    const failure = { ok: false, code: "vault_reset", message: "云端同步信箱已被清空或重建，请轮换密钥。" };
    const events: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async path => {
      events.push(path);
      return Response.json(failure, { status: 400 });
    }));
    await expect(syncAfterActivation(action => events.push(action), feedback => events.push(feedback))).resolves.toEqual(failure);
    expect(events).toEqual(["sync-now", "/api/sync/sync-now", { action: "sync-now", ok: false,
      message: "云端同步组数据已被清空或重建，请更换同步组密钥，或退出后重新加入。" }]);
  });

  it("renders the active overview with safe local status, quota and settings controls", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const html = renderPanel(paired);
    for (const label of ["影院设备", "影院主机", "正在负责追更", "立即同步", "上次同步", "拉取 8 / 推送 3",
      "同步记录 320 / 50,000", "字幕空间 2 MB / 512 MB", paired.maskedKey!, "本机名称", "保存设置", "更换密钥与退出",
      "更换同步组密钥", "同时清空旧同步组的云端数据", "退出同步组", "同时清空云端同步组数据（组内所有设备都将停止同步）"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('data-slot="service-collapsible"');
    expect(html).not.toContain(">网盘登录</h3>");
    expect(html).not.toContain("跨设备获取队列");
    expect(html).not.toContain(reveal.formattedKey);
    expect(html).not.toContain(reveal.pairingUri);
    expect(html).not.toContain(reveal.qrDataUrl);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps host actions out of viewer and standby pages, even while holding patrol", () => {
    expect(renderPanel(paired)).toContain("正在负责追更");
    expect(renderPanel({ ...paired, patrolLease: { ...paired.patrolLease, active: false } })).not.toContain("正在负责追更");
    for (const standby of [true, false]) {
      const status: SyncStatusSnapshot = { ...paired, role: "follower", cinemaRole: standby ? "standby" : "viewer",
        cinema: { hostId: "host", times: ["06:00"], rev: 1, standbyIds: standby ? [paired.deviceId] : [] },
        group: { ...fullGroup, devices: [{ ...self, role: "follower" }, { ...self, deviceId: "host", label: "远端", isSelf: false, holdsPatrol: false }] } };
      const html = renderPanel(status);
      expect(html).toContain(standby ? "备用设备" : "观影设备");
      expect(html.includes("正在负责追更")).toBe(standby);
      expect(html).toContain("退出影院");
      expect(html).toContain("本机名称");
      for (const term of ["邀请新设备", "更换同步组密钥", "清空云端", "管理「", "同步服务地址", "同步记录", "拉取 ", paired.maskedKey!])
        expect(html).not.toContain(term);
    }
  });

  it("renders only plain-language copy and never exposes the internal sync identifier", () => {
    const staleFailure = { ...paired.lastSyncResult!, ok: false, message: "Vault 已清空，请轮换密钥。" };
    const before = renderPanel({ ...unpaired, vaultId: paired.vaultId, drives });
    const after = renderPanel({ ...paired, drives, group: fullGroup, orders, lastSyncResult: staleFailure });
    for (const html of [before, after]) {
      expect(html).not.toMatch(forbidden);
      expect(html).not.toContain(paired.vaultId);
    }
    expect(after).toContain("同步失败，可重试");
  });

  it("shows the local-only frozen state and the matching 123 note in each mode", () => {
    const drive = { ...pan123, status: "frozen", credentialMode: "local_override" } as const;
    const html = renderPanel({ ...paired, drives: [drive] });
    for (const text of ["123 云盘", "家庭盘", "本机掉线", "仅本机登录", "在本机登录", "测试连接", singleSessionNotes.local_override]) expect(html).toContain(text);
    expect(html).not.toContain(drive.providerUid);
    expect(html).not.toContain(singleSessionNotes.synced);
    expect(html).toContain('aria-checked="false"');
    const shared = renderPanel({ ...paired, drives: [pan123] });
    expect(shared).toContain(singleSessionNotes.synced);
    expect(shared).not.toContain(singleSessionNotes.local_override);
    const other = renderPanel({ ...paired, drives: [drives[0]!] });
    expect(other).not.toContain("123 云盘");
    expect(other).toContain("本机正常");
    expect(other).toContain('aria-checked="true"');
  });

  it("keeps pairing material out of the closed view, reveals only after an explicit POST, and removes it when hidden", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, status: paired, reveal }));
    vi.stubGlobal("fetch", fetch);
    const renderPairing = (value: SyncPairingReveal | null) => renderToStaticMarkup(createElement(SyncPairingBlock, {
      status: paired, full: false, reveal: value, pending: false, onReveal: vi.fn(), onHide: vi.fn(),
    }));
    const closed = renderPairing(null);
    expect(closed).toContain("邀请新设备");
    expect(closed).not.toContain(reveal.formattedKey);
    expect(fetch).not.toHaveBeenCalled();

    const result = await submitSyncRequest({ action: "reveal" });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/sync/reveal", expect.objectContaining({ method: "POST", body: "{}", cache: "no-store", credentials: "same-origin" }));
    if (!result.ok || !result.reveal) throw new Error("Expected explicit reveal payload");
    const open = renderPairing(result.reveal);
    for (const text of [reveal.formattedKey, reveal.qrDataUrl, 'alt="同步组邀请二维码"', 'width="176"', "复制邀请码", "复制邀请链接", "收起邀请码",
      "邀请码也是恢复密钥。持有人能访问片库和共享的网盘登录，请妥善保管，只给自己的设备使用。"]) expect(open).toContain(text);
    expect(open).not.toContain(reveal.pairingUri); // Only copied on demand, never used as an href.
    expect(open).not.toContain(reveal.vaultId);
    expect(open).not.toMatch(forbidden);
    const hidden = renderPairing(null);
    expect(hidden).not.toContain(reveal.formattedKey);
    expect(hidden).not.toContain(reveal.qrDataUrl);
  });

  it("submits the pairing input as a POST body rather than URL parameters", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, status: paired }));
    vi.stubGlobal("fetch", fetch);
    const input = { keyOrUri: reveal.pairingUri, role: "follower" } as const;
    expect(await submitSyncRequest({ action: "pair", input })).toEqual({ ok: true, status: paired });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/sync/pair", expect.objectContaining({ method: "POST", redirect: "manual", body: JSON.stringify(input) }));
  });

  it("does not follow the remote auth proxy redirect with a pairing body", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.redirect("http://mediary.local/login", 307));
    vi.stubGlobal("fetch", fetch);
    const result = await submitSyncRequest({ action: "pair", input: { keyOrUri: reveal.pairingUri, role: "follower" } });
    expect(result).toMatchObject({ ok: false, code: "unauthorized" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith("/api/sync/pair", expect.objectContaining({ redirect: "manual" }));
  });
});

describe("SyncPanel group management", () => {
  it("falls back to a non-removable row for this device when no roster is available", () => {
    for (const status of [paired, { ...paired, group: { ...fullGroup, devices: [], liveCount: 1, full: false } }]) {
      const html = renderPanel(status);
      expect(html).toContain("1 / 5 台");
      expect(html).toMatch(/<li[^>]*>.*家里 NAS.*>本机<.*>影院主机<.*>状态未知<.*<\/li>/);
      expect(html).not.toContain('aria-label="管理「');
    }
  });

  it("shows a roster, presence, and the sync group limit without making self or evicted devices removable", () => {
    const away = { ...peer("old-phone", "旧手机", "offline", "mobile"), evicted: true };
    const group = { ...fullGroup, devices: [...devices, away] };
    const html = renderPanel({ ...paired, group });
    expect(html).toContain("5 / 5 台");
    for (const text of ["影院设备", "未命名设备", "正在负责追更", "近期活跃", "离线", "状态未知",
      "当前已满 5 台设备", "显示邀请码", "lucide-smartphone", "lucide-laptop"]) expect(html).toContain(text);
    expect(html).toContain('aria-label="管理「书房电脑」"');
    expect(html).not.toContain('aria-label="管理「家里 NAS」"');
    expect(html).not.toContain("旧手机");
    expect(html).not.toContain("确认移除");

    const available = renderPanel({ ...paired, group: { ...group, devices: devices.slice(0, 3), liveCount: 3, full: false } });
    expect(available).toContain("3 / 5 台");
    expect(available).toContain("邀请新设备");
    expect(available).not.toContain("当前已满");
  });

  it("shows all order states and only offers cancellation on dispatched or waiting requests", () => {
    const html = renderPanel({ ...paired, orders });
    for (const text of ["跨设备获取队列", "星际穿越", ">获取<", "已交给 书房电脑", "沙丘", ">换源<", "等待主处理设备上线", "待设备重新联网。",
      "正在处理", "已完成", "未成功", "已取消"]) expect(html).toContain(text);
    expect(html.match(/aria-label="取消「[^」]+」的请求"/g)).toEqual([
      'aria-label="取消「星际穿越」的请求"', 'aria-label="取消「沙丘」的请求"',
    ]);
    expect(renderPanel({ ...paired, orders: [] })).not.toContain("跨设备获取队列");
  });

  it("puts the quarantine notice first and only allows resuming while paused", () => {
    const html = renderPanel(evicted);
    expect(html.indexOf("已移出同步组")).toBeLessThan(html.indexOf("设备与同步"));
    expect(html).toMatch(/data-service-pill="warn"[^>]*>自动追更已暂停/);
    expect(html).toContain("这台设备已被「书房电脑」移出同步组。片库仍保留在本机。");
    expect(html).toContain("恢复为本机独立使用");
    const noLongerPaused = renderPanel({ ...evicted, notice: { ...evictionNotice, byLabel: null, quarantined: false } });
    expect(noLongerPaused).toMatch(/data-service-pill="warn"[^>]*>已移出/);
    expect(noLongerPaused).toContain("这台设备已被组内其他设备移出同步组");
    expect(noLongerPaused).not.toContain("恢复为本机独立使用");
    expect(renderPanel(paired)).not.toContain("已移出同步组");
  });

  it.each([
    [{ action: "evict-device", input: { deviceId: "pc" } }, '{"deviceId":"pc"}'],
    [{ action: "cancel-order", input: { key: dispatched.key } }, '{"key":"order-1"}'],
    [{ action: "dismiss-notice" }, "{}"],
  ] as const)("posts %j to its own endpoint", async (command, body) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, status: paired }));
    vi.stubGlobal("fetch", fetch);
    await expect(submitSyncRequest(command)).resolves.toEqual({ ok: true, status: paired });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`/api/sync/${command.action}`, expect.objectContaining({ method: "POST", body, credentials: "same-origin", redirect: "manual" }));
  });

  it("merges the probed roster, orders and notice without replacing local fields or another group", () => {
    const remoteQuota = { ...paired.remoteQuota!, recordCount: 200 };
    const patrolLease = { ...paired.patrolLease, active: false };
    const probed = { ...paired, remoteQuota, patrolLease, group: fullGroup, orders, notice: null, deviceLabel: "过时的名称", cursor: 1 };
    const current = { ...paired, cursor: 2 };
    expect(mergeProbedStatus(current, probed)).toEqual({ ...current, remoteQuota, patrolLease, group: fullGroup, orders, notice: null });
    expect(mergeProbedStatus(current, { ...probed, vaultId: "different-group" })).toBe(current);
    expect(mergeProbedStatus(current, { ...probed, serverUrl: "https://other.example.test" })).toBe(current);
    expect(mergeProbedStatus(evicted, { ...evicted, notice: { ...evictionNotice, quarantined: false } }).notice?.quarantined).toBe(false);
    expect(mergeProbedStatus(current, evicted)).toBe(evicted);
    expect(mergeProbedStatus(current, { ...evicted, serverUrl: "https://other.example.test" })).toBe(current);
    expect(mergeProbedStatus({ ...current, group: fullGroup, orders }, paired)).not.toHaveProperty("group");
    const rejoined = { ...current, vaultId: "new-group" };
    expect(mergeProbedStatus(rejoined, evicted, current)).toBe(rejoined);
  });
});

describe("SyncSection", () => {
  it("renders nothing in demo mode without looking up the owner or reading sync status", async () => {
    mocks.isDemoMode.mockReturnValue(true);
    expect(await SyncSection()).toBeNull();
    expect(connection).toHaveBeenCalledOnce();
    expect(mocks.resolveCurrentIsOwner).not.toHaveBeenCalled();
    expect(mocks.getSyncStatusSnapshot).not.toHaveBeenCalled();
  });

  it("renders nothing for non-owners", async () => {
    mocks.resolveCurrentIsOwner.mockResolvedValue(false);
    expect(await SyncSection()).toBeNull();
    expect(mocks.getSyncStatusSnapshot).not.toHaveBeenCalled();
  });

  it("renders the local snapshot without remotely probing or fetching a reveal", async () => {
    const section = await SyncSection();
    expect(mocks.getSyncStatusSnapshot).toHaveBeenCalledExactlyOnceWith(undefined, { probeRemote: false });
    expect(connection).toHaveBeenCalledBefore(mocks.getSyncStatusSnapshot);
    const html = renderToStaticMarkup(section);
    expect(html).toContain('id="mediary-sync"');
    expect(html).toContain("影院设备");
    expect(html).not.toContain("零知识");
    expect(html).not.toContain("密文");
    expect(html).toContain(paired.maskedKey);
    expect(html).not.toContain(reveal.formattedKey);
    expect(html).not.toContain(reveal.qrDataUrl);
  });
});
