import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const { startManualPatrolInBackground, workerHasConfiguredDrive, requireAuthenticatedAccountId,
  resolveCurrentIsOwner, UnauthenticatedAccountError } = vi.hoisted(() => ({
  startManualPatrolInBackground: vi.fn(),
  workerHasConfiguredDrive: vi.fn(async () => true),
  requireAuthenticatedAccountId: vi.fn(async () => "acct_default"),
  resolveCurrentIsOwner: vi.fn(async () => true),
  UnauthenticatedAccountError: class extends Error {},
}));
vi.mock("../lib/workflow-runtime", () => ({
  requireAuthenticatedAccountId,
  startManualPatrolInBackground,
  workerHasConfiguredDrive,
  UnauthenticatedAccountError,
}));
vi.mock("../lib/settings-attention-server", () => ({ resolveCurrentIsOwner }));

import { runPatrolNowAction } from "./actions";

const prevDemo = process.env.MEDIA_TRACK_DEMO_MODE;
afterEach(() => {
  vi.clearAllMocks();
  workerHasConfiguredDrive.mockResolvedValue(true);
  requireAuthenticatedAccountId.mockResolvedValue("acct_default");
  resolveCurrentIsOwner.mockResolvedValue(true);
  if (prevDemo === undefined) delete process.env.MEDIA_TRACK_DEMO_MODE;
  else process.env.MEDIA_TRACK_DEMO_MODE = prevDemo;
});

describe("runPatrolNowAction", () => {
  it("refuses with a brand-agnostic message when no drive is connected", async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    workerHasConfiguredDrive.mockResolvedValue(false);
    expect(await runPatrolNowAction()).toEqual({
      success: false,
      message: "尚未连接任何网盘，请先在「设置 → 网盘与片源」中绑定网盘后再巡检。",
    });
    expect(startManualPatrolInBackground).not.toHaveBeenCalled();
  });

  it("refuses unauthenticated callers before running patrol", async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    requireAuthenticatedAccountId.mockRejectedValueOnce(new UnauthenticatedAccountError("请先登录"));
    expect(await runPatrolNowAction()).toEqual({ success: false, message: "请先登录" });
    expect(startManualPatrolInBackground).not.toHaveBeenCalled();
  });

  it("refuses non-owner callers before running patrol", async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    resolveCurrentIsOwner.mockResolvedValueOnce(false);
    const res = await runPatrolNowAction();
    expect(res.success).toBe(false);
    expect(startManualPatrolInBackground).not.toHaveBeenCalled();
  });

  it("says so plainly when an update is holding new runs", async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    startManualPatrolInBackground.mockResolvedValueOnce({ started: false, reason: "update_in_progress" });
    expect(await runPatrolNowAction()).toEqual({ success: false, message: "正在更新，更新完成后再巡检。" });
  });

  it("acknowledges the background start rather than claiming it finished", async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    startManualPatrolInBackground.mockResolvedValueOnce({ started: true });
    expect(await runPatrolNowAction()).toEqual({
      success: true, started: true, message: "已在后台启动巡检，可在右上角任务队列查看实时进度。",
    });
    expect(startManualPatrolInBackground).toHaveBeenCalledOnce();
  });
});
