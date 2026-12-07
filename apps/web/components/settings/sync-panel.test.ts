import { connection } from "next/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncPairingReveal, SyncStatusSnapshot } from "../../lib/sync-types";
import { initialDriveModes, pairingServerOrigin, setupCommand, submitSyncRequest, syncAfterActivation, SyncPairingBlock, SyncPanel } from "./sync-panel";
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
  ...unpaired, enabled: true, vaultId: "vault-1", maskedKey: "MS1-••••-QABC", deviceId: "nas1", deviceLabel: "家里 NAS",
  lastSyncAt: "2026-07-01T12:00:00.000Z",
  lastSyncResult: { ok: true, pulled: 8, pushed: 3, remainingConflicts: 0, at: "2026-07-01T12:00:00.000Z" },
  remoteQuota: { exists: true, recordCount: 320, maxRecords: 50_000, blobBytes: 2 * 1024 * 1024, maxBlobBytes: 512 * 1024 * 1024 },
  patrolLease: { holderDeviceId: "nas1", holderIsSelf: true, expiresAtMs: 1782908100000, active: true },
};
const reveal: SyncPairingReveal = {
  vaultId: "vault-1", formattedKey: "MS1-FAKE-TEST-QABC", pairingUri: "mediary-sync://pair?v=1&k=FAKETEST",
  qrDataUrl: "data:image/png;base64,cXJjb2Rl", serverUrl: paired.serverUrl,
};

const renderPanel = (initialStatus: SyncStatusSnapshot) => renderToStaticMarkup(createElement(SyncPanel, { initialStatus }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isDemoMode.mockReturnValue(false);
  mocks.resolveCurrentIsOwner.mockResolvedValue(true);
  mocks.getSyncStatusSnapshot.mockResolvedValue(paired);
});
afterEach(() => vi.unstubAllGlobals());

describe("SyncPanel", () => {
  it("renders the two unpaired paths and defaults new peers to follower", () => {
    const html = renderPanel(unpaired);
    expect(html).toContain("新建加密同步库");
    expect(html).toContain("开启多端同步");
    expect(html).toContain("接入已有同步库");
    expect(html).toContain("验证并接入");
    expect(html).toContain('aria-label="同步密钥或配对链接"');
    expect(html).toContain('type="password"');
    expect(html).toContain('method="post"');
    expect(html).toContain('<option value="follower" selected="">仅点播从设备（推荐）</option>');
    expect(html).toMatch(/<input[^>]+aria-label="同步服务地址"[^>]+type="url"[^>]+value="https:\/\/sync\.example\.test"/);
    expect(html).not.toContain("立即同步");
  });

  it("renders pre-activation consent and includes the selected policies in both setup requests", async () => {
    const drive = { storageId: "cs_123", provider: "pan123", providerUid: "123-uid", label: "家庭盘", status: "active",
      credentialMode: "synced", singleSessionSensitive: true, credentialEpoch: 1 } as const;
    const other = { ...drive, storageId: "cs_115", provider: "pan115", label: "追剧盘", singleSessionSensitive: false };
    const html = renderPanel({ ...unpaired, drives: [drive, other] });
    expect(html.indexOf("本机已有网盘的登录态策略")).toBeLessThan(html.indexOf("开启多端同步"));
    expect(html).toContain('aria-label="家庭盘：登录态策略"');
    expect(html).toContain('<option value="local_override" selected="">本机独立登录</option>');
    const defaults = initialDriveModes([drive, other]);
    expect(defaults).toEqual({ cs_123: "local_override", cs_115: "synced" });
    expect(initialDriveModes([{ ...drive, credentialModeExplicit: true }])).toEqual({ cs_123: "synced" });
    const driveModes = { ...defaults, cs_115: "local_override" as const };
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
    const failure = { ok: false, code: "vault_reset", message: "云端同步信箱已被清空或重建。" };
    const events: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async path => {
      events.push(path);
      return Response.json(failure, { status: 400 });
    }));
    await expect(syncAfterActivation(action => events.push(action), feedback => events.push(feedback))).resolves.toEqual(failure);
    expect(events).toEqual(["sync-now", "/api/sync/sync-now", { action: "sync-now", ok: false, message: failure.message }]);
  });

  it("renders the active overview with safe local status, quota and settings controls", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const html = renderPanel(paired);
    for (const label of ["已开启 · E2EE", "主巡检设备", "巡检租约生效", "立即同步", "最近同步：", "拉取 8 / 推送 3", "云端记录 320 / 50,000", "字幕块 2 MB / 512 MB", paired.maskedKey!, "Vault ID", "vault-1", "本机角色与多 IP 防风控", "密钥轮换与断开同步"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('data-slot="service-collapsible"');
    expect(html).not.toContain("网盘登录态同步策略");
    expect(html).not.toContain(reveal.formattedKey);
    expect(html).not.toContain(reveal.pairingUri);
    expect(html).not.toContain(reveal.qrDataUrl);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("distinguishes a different lease holder, an inactive lease and follower mode", () => {
    const other = { ...paired, patrolLease: { ...paired.patrolLease, holderDeviceId: "other", holderIsSelf: false } };
    expect(renderPanel(other)).toContain("另一设备持有租约");
    expect(renderPanel({ ...other, role: "follower" })).not.toContain("另一设备持有租约");
    expect(renderPanel({ ...other, patrolLease: { ...other.patrolLease, active: false } })).toContain("尚未取得巡检租约");
  });

  it("renders a useful summary for failed sync cycles", () => {
    expect(renderPanel({ ...paired, lastSyncResult: { ...paired.lastSyncResult!, ok: false } })).toContain("同步失败，可重试");
  });

  it("shows the local-only frozen state and 123 single-session warning only when relevant", () => {
    const drive = {
      storageId: "drive1", provider: "pan123", providerUid: "test-uid", label: "家庭盘",
      status: "frozen", credentialMode: "local_override", credentialEpoch: 1, singleSessionSensitive: true,
    } as const;
    const html = renderPanel({ ...paired, drives: [drive] });
    for (const text of ["123 云盘", "家庭盘", "本机掉线", "本机独立登录", "不会冻结其他设备", "123云盘单会话限制", "多端异地活跃易互踢"]) expect(html).toContain(text);
    expect(html).not.toContain(drive.providerUid);
    const other = renderPanel({ ...paired, drives: [{ ...drive, provider: "pan115", singleSessionSensitive: false, status: "active", credentialMode: "synced" }] });
    expect(other).not.toContain("123云盘单会话限制");
    expect(other).toContain("本机正常");
    expect(other).toContain('aria-checked="true"');
  });

  it("keeps pairing material out of the closed view, reveals only after an explicit POST, and removes it when hidden", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, status: paired, reveal }));
    vi.stubGlobal("fetch", fetch);
    const renderPairing = (value: SyncPairingReveal | null) => renderToStaticMarkup(createElement(SyncPairingBlock, {
      status: paired, reveal: value, pending: false, onReveal: vi.fn(), onHide: vi.fn(),
    }));
    const closed = renderPairing(null);
    expect(closed).toContain("显示配对二维码与密钥");
    expect(closed).not.toContain(reveal.formattedKey);
    expect(fetch).not.toHaveBeenCalled();

    const result = await submitSyncRequest({ action: "reveal" });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/sync/reveal", expect.objectContaining({ method: "POST", body: "{}", cache: "no-store", credentials: "same-origin" }));
    if (!result.ok || !result.reveal) throw new Error("Expected explicit reveal payload");
    const open = renderPairing(result.reveal);
    for (const text of [reveal.formattedKey, reveal.qrDataUrl, 'alt="Mediary Sync 配对二维码"', 'width="176"', "复制同步密钥", "复制配对链接", "隐藏密钥", "遗失后无法代为找回"]) expect(open).toContain(text);
    expect(open).not.toContain(reveal.pairingUri); // Only copied on demand, never used as an href.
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
    expect(html).toContain("多端零知识同步");
    expect(html).toContain(paired.maskedKey);
    expect(html).not.toContain(reveal.formattedKey);
    expect(html).not.toContain(reveal.qrDataUrl);
  });
});
