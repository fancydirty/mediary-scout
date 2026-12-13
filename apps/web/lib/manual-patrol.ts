import { resolveCurrentIsOwner } from "./settings-attention-server";
import {
  requireAuthenticatedAccountId,
  startManualPatrolInBackground,
  UnauthenticatedAccountError,
  workerHasConfiguredDrive,
} from "./workflow-runtime";

export type ManualPatrolResponse =
  | { success: false; message: string }
  | { success: true; started: true; message: string }
  | { success: true; alreadyRunning: true; message: string };

/** Shared by the browser mutation route and the legacy Server Action. Both
 *  callers reject demo writes before reaching these request-time guards. */
export async function requestManualPatrol(): Promise<{ body: ManualPatrolResponse; status: number }> {
  const refuse = (status: number, message: string) => ({ status, body: { success: false as const, message } });
  try {
    await requireAuthenticatedAccountId();
    if (!(await resolveCurrentIsOwner())) {
      return refuse(403, "仅站点所有者可以手动触发全量巡检。");
    }
    if (!(await workerHasConfiguredDrive())) {
      return refuse(409, "尚未连接任何网盘，请先在「设置 → 网盘与片源」中绑定网盘后再巡检。");
    }
    const result = await startManualPatrolInBackground();
    if (result.started) {
      return { status: 202, body: { success: true, started: true, message: "已在后台启动巡检，可在右上角任务队列查看实时进度。" } };
    }
    switch (result.reason) {
      case "already_running":
        return { status: 200, body: { success: true, alreadyRunning: true, message: "巡检已在后台运行，可在右上角任务队列查看进度。" } };
      case "update_in_progress":
        return refuse(409, "正在更新，更新完成后再巡检。");
      case "not_primary":
        return refuse(409, "当前设备不是主巡检节点，请在主巡检设备上触发巡检。");
    }
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) return refuse(401, error.message);
    console.error("[patrol-now] could not start sweep:", error);
    return refuse(500, "暂时无法启动巡检，请稍后再试。");
  }
}
