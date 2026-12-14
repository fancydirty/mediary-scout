import { isQueueClaimableKind, type NotificationEvent } from "@media-track/workflow";
import { getActivityRunDetail, type ActivityRunDetail } from "../activity-detail";
import {
  getActivityView,
  type ActivityActiveRun,
  type ActivityCompletedItem,
  type RetryRefusalReason,
} from "../activity-view";
import {
  getForeignWorkReview,
  getWorkflowRepository,
  notificationWindowSince,
  runScheduledType3,
  workerHasConfiguredDrive,
  type ForeignWorkFinding,
} from "../workflow-runtime";
import { assertWritable, fail, ok, type ServiceResult } from "./types";

export interface GetActivityInput {
  limit?: number;
  runId?: string;
}

export interface ActivityNotificationSummary {
  id: string;
  workflowRunId: string;
  kind: NotificationEvent["kind"];
  title: string;
  body: string;
  createdAt: string;
}

export interface ActivitySummaryResult {
  mode: "summary";
  active: ActivityActiveRun[];
  recentCompleted: ActivityCompletedItem[];
  notifications: ActivityNotificationSummary[];
}

export interface ActivityDetailResult {
  mode: "detail";
  detail: ActivityRunDetail;
  foreignWorkFindings: ForeignWorkFinding[];
}

export async function getActivityService(
  accountId: string,
  input: GetActivityInput = {},
): Promise<ServiceResult<ActivitySummaryResult | ActivityDetailResult>> {
  const repo = getWorkflowRepository();
  const runId = typeof input.runId === "string" ? input.runId.trim() : "";

  if (runId) {
    const [detail, foreignWork] = await Promise.all([
      getActivityRunDetail({ repository: repo, runId, accountId }),
      getForeignWorkReview(runId, accountId),
    ]);
    if (!detail) {
      return fail("NOT_FOUND", `未找到运行记录：${runId}`);
    }
    const findings = foreignWork?.findings ?? [];
    return ok(
      {
        mode: "detail",
        detail,
        foreignWorkFindings: findings,
      },
      `任务「${detail.title}」（${detail.kindLabel}）当前状态：${detail.status}，共 ${detail.steps.length} 步追踪记录${findings.length > 0 ? `，含 ${findings.length} 组待确认异片文件` : ""}。`,
    );
  }

  const rawLimit = input.limit ?? 20;
  const limit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? Math.min(50, Math.max(1, Math.trunc(rawLimit)))
      : 20;

  const [activityView, notifications] = await Promise.all([
    getActivityView({ repository: repo, accountId }),
    repo.listNotifications({
      accountId,
      since: notificationWindowSince(),
      limit,
    }),
  ]);

  const notificationItems: ActivityNotificationSummary[] = notifications.slice(0, limit).map((n) => ({
    id: n.id,
    workflowRunId: n.workflowRunId,
    kind: n.kind,
    title: n.title,
    body: n.body,
    createdAt: n.createdAt,
  }));

  return ok(
    {
      mode: "summary",
      active: activityView.active,
      recentCompleted: activityView.recentCompleted,
      notifications: notificationItems,
    },
    `当前有 ${activityView.active.length} 个进行中/排队中任务，最近 7 天共 ${notificationItems.length} 条通知。`,
  );
}

export type RunWorkflowActionInput =
  | { action: "patrol_now" }
  | { action: "retry_run"; runId: string };

export async function runWorkflowActionService(
  accountId: string,
  input: RunWorkflowActionInput,
): Promise<ServiceResult<Record<string, unknown>>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  if (input.action === "patrol_now") {
    if (typeof workerHasConfiguredDrive === "function" && !(await workerHasConfiguredDrive())) {
      return fail("DRIVE_FROZEN", "尚未连接任何网盘，请先在「网盘连接」中绑定网盘后再巡检。", {
        remediation: "请在设置 → 网盘连接绑定至少一个网盘。",
      });
    }
    const result = await runScheduledType3({ force: true, accountId });
    if (result.skipped === "update_in_progress") {
      return fail("IN_FLIGHT_CONFLICT", "系统正在更新，更新完成后再巡检。");
    }
    return ok(
      {
        action: "patrol_now",
        checked: result.outcomes.length,
        outcomes: result.outcomes,
      },
      `已完成一次全量巡检，共检查 ${result.outcomes.length} 个追踪条目。`,
    );
  }

  if (input.action === "retry_run") {
    const runId = typeof input.runId === "string" ? input.runId.trim() : "";
    if (!runId) {
      return fail("VALIDATION_ERROR", "retry_run 需要提供 runId。");
    }
    const repo = getWorkflowRepository();
    const result = await repo.retryFailedWorkflowRun(runId, accountId);
    if (result.status === "retried") {
      return ok(
        {
          action: "retry_run",
          status: "retried",
          runId,
        },
        `已重新排队失败任务 ${runId}。`,
      );
    }
    const snapshot = await repo.getWorkflowRunSnapshot(runId, accountId);
    const reason: RetryRefusalReason =
      snapshot &&
      snapshot.workflowRun.status === "failed" &&
      !isQueueClaimableKind(snapshot.workflowRun.kind)
        ? "kind_not_retriable"
        : "not_failed";
    return fail(
      "NOT_RETRIABLE",
      reason === "kind_not_retriable"
        ? "巡检任务不支持单独重试，请直接触发一次全量巡检（patrol_now）。"
        : "该任务当前不是失败状态或不存在，无法重试。",
      { details: { status: "not_retriable", reason, runId } },
    );
  }

  return fail("VALIDATION_ERROR", `不支持的工作流操作：${String((input as { action?: unknown }).action)}`);
}

export async function cancelRunService(
  accountId: string,
  input: { runId: string },
): Promise<ServiceResult<{ status: "cancelled"; runId: string }>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const runId = typeof input.runId === "string" ? input.runId.trim() : "";
  if (!runId) {
    return fail("VALIDATION_ERROR", "runId 不能为空。");
  }

  const repo = getWorkflowRepository();
  const result = await repo.cancelQueuedWorkflowRun(runId, accountId);
  if (result.status === "cancelled") {
    return ok(
      { status: "cancelled", runId },
      `已取消排队任务 ${runId}（若为首次获取，已同步取消该次追踪；若为换源任务，留言已退回等待巡检）。`,
    );
  }
  return fail(
    "NOT_CANCELLABLE",
    "任务已开始运行、已结束或不存在，无法取消。",
    { details: { status: "not_cancellable", runId } },
  );
}
