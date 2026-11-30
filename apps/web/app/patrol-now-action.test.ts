import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const runScheduledType3 = vi.fn();
const workerHasConfiguredDrive = vi.fn(async () => true);
const requireAuthenticatedAccountId = vi.fn(async () => "acct_default");
const resolveCurrentIsOwner = vi.fn(async () => true);
vi.mock("../lib/workflow-runtime", () => ({
  requireAuthenticatedAccountId: () => requireAuthenticatedAccountId(),
  runScheduledType3: (...args: unknown[]) => runScheduledType3(...args),
  workerHasConfiguredDrive: () => workerHasConfiguredDrive(),
}));
vi.mock("../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: () => resolveCurrentIsOwner(),
}));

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
      message: "尚未连接任何网盘，请先在「设置 → 网盘」中绑定网盘后再巡检。",
    });
    expect(runScheduledType3).not.toHaveBeenCalled();
  });

  it("refuses unauthenticated callers before running patrol", async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    requireAuthenticatedAccountId.mockRejectedValueOnce(new Error("请先登录"));
    const res = await runPatrolNowAction();
    expect(res.success).toBe(false);
    expect(runScheduledType3).not.toHaveBeenCalled();
  });

  it("refuses non-owner callers before running patrol", async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    resolveCurrentIsOwner.mockResolvedValueOnce(false);
    const res = await runPatrolNowAction();
    expect(res.success).toBe(false);
    expect(runScheduledType3).not.toHaveBeenCalled();
  });

  it("says so plainly when an update is holding new runs", async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    runScheduledType3.mockResolvedValue({ skipped: "update_in_progress", outcomes: [] });
    expect(await runPatrolNowAction()).toEqual({ success: false, message: "正在更新，更新完成后再巡检。" });
    expect(runScheduledType3).toHaveBeenCalledWith({ force: true });
  });

  it("reports how many items it checked otherwise", async () => {
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    runScheduledType3.mockResolvedValue({ outcomes: [{}, {}] });
    expect(await runPatrolNowAction()).toEqual({ success: true, checked: 2 });
  });
});
