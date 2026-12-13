import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { connection, isOwner, requireAccount, hasDrive, start, status, UnauthenticatedAccountError } = vi.hoisted(() => ({
  connection: vi.fn(async () => {}),
  isOwner: vi.fn(async () => true),
  requireAccount: vi.fn(async () => "acct_default"),
  hasDrive: vi.fn(async () => true),
  start: vi.fn(),
  status: vi.fn(async () => ({ running: true, lastCompletedAt: "2026-12-08T08:30:00Z" })),
  UnauthenticatedAccountError: class extends Error {},
}));
vi.mock("next/server", async (importOriginal) => ({ ...await importOriginal<typeof import("next/server")>(), connection }));
vi.mock("../../../../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: isOwner }));
vi.mock("../../../../lib/workflow-runtime", () => ({
  requireAuthenticatedAccountId: requireAccount,
  workerHasConfiguredDrive: hasDrive,
  startManualPatrolInBackground: start,
  getPatrolStatus: status,
  UnauthenticatedAccountError,
}));

import { GET, POST } from "./route";

const origin = "http://localhost:3000";
function request(headers: Record<string, string> = {}) {
  return new NextRequest(`${origin}/api/patrol/now`, {
    method: "POST", headers: { host: "localhost:3000", origin, ...headers },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  start.mockResolvedValue({ started: true });
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /api/patrol/now", () => {
  it("returns private read-only completion status without starting a sweep", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ running: true, lastCompletedAt: "2026-12-08T08:30:00Z" });
    expect(start).not.toHaveBeenCalled();
  });

  it("does not read instance status for unauthenticated or non-owner callers", async () => {
    requireAccount.mockRejectedValueOnce(new UnauthenticatedAccountError("请先登录"));
    expect((await GET()).status).toBe(401);
    isOwner.mockResolvedValueOnce(false);
    expect((await GET()).status).toBe(403);
    expect(status).not.toHaveBeenCalled();
  });
});

describe("POST /api/patrol/now", () => {
  it("rejects a cross-origin browser mutation even on a LAN without logins", async () => {
    const response = await POST(request({ origin: "http://elsewhere.local", "sec-fetch-site": "cross-site" }));
    expect(response.status).toBe(403);
    expect(isOwner).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses writes in demo mode", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    const response = await POST(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ success: false, message: "演示站只读" });
    expect(isOwner).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("does not start for non-owners", async () => {
    isOwner.mockResolvedValueOnce(false);
    expect((await POST(request())).status).toBe(403);
    expect(connection).toHaveBeenCalledOnce();
    expect(requireAccount).toHaveBeenCalledBefore(isOwner);
    expect(hasDrive).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("requires an authenticated account", async () => {
    requireAccount.mockRejectedValueOnce(new UnauthenticatedAccountError("请先登录"));
    const response = await POST(request());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ success: false, message: "请先登录" });
    expect(isOwner).not.toHaveBeenCalled();
    expect(hasDrive).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("does not start when there's no configured drive", async () => {
    hasDrive.mockResolvedValueOnce(false);
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ success: false, message: "尚未连接任何网盘，请先在「设置 → 网盘与片源」中绑定网盘后再巡检。" });
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    ["update_in_progress", "正在更新，更新完成后再巡检。"],
    ["not_primary", "当前设备不是主巡检节点，请在主巡检设备上触发巡检。"],
  ])("maps %s into a helpful refusal", async (reason, message) => {
    start.mockResolvedValueOnce({ started: false, reason });
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ success: false, message });
  });

  it("acknowledges a sweep already in progress", async () => {
    start.mockResolvedValueOnce({ started: false, reason: "already_running" });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true, alreadyRunning: true, message: "巡检已在后台运行，可在右上角任务队列查看进度。",
    });
  });

  it("accepts same-origin requests on a bracketed IPv6 LAN address", async () => {
    const ipv6 = "http://[::1]:3300";
    const response = await POST(new NextRequest(`${ipv6}/api/patrol/now`, {
      method: "POST", headers: { host: "[0:0:0:0:0:0:0:1]:3300", origin: ipv6, "sec-fetch-site": "same-origin" },
    }));
    expect(response.status).toBe(202);
    expect(start).toHaveBeenCalledOnce();
  });

  it("accepts a proxied same-origin request when the forwarded host spells the default HTTPS port", async () => {
    const response = await POST(request({ origin: "https://nas.example", "x-forwarded-host": "nas.example:443", "x-forwarded-proto": "https" }));
    expect(response.status).toBe(202);
    expect(start).toHaveBeenCalledOnce();
  });

  it("accepts a fully qualified LAN hostname with a trailing DNS root dot", async () => {
    const response = await POST(request({ host: "nas.home.arpa.:3300", origin: "http://nas.home.arpa.:3300" }));
    expect(response.status).toBe(202);
    expect(start).toHaveBeenCalledOnce();
  });

  it("rejects an invalid bracketed host even with same-origin fetch metadata", async () => {
    expect((await POST(request({ host: "[::::]:3000", "sec-fetch-site": "same-origin" }))).status).toBe(403);
    expect(start).not.toHaveBeenCalled();
  });

  it("returns 202 and a background start receipt", async () => {
    const response = await POST(request());
    expect(response.status).toBe(202);
    expect(start).toHaveBeenCalledOnce();
    expect(await response.json()).toEqual({
      success: true, started: true, message: "已在后台启动巡检，可在右上角任务队列查看实时进度。",
    });
  });
});
