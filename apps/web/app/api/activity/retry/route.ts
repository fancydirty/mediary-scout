import { isDemoMode } from "../../../../lib/demo-mode";
import { connection, NextResponse, type NextRequest } from "next/server";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { checkQueueDiscovery, getCurrentAccountId, getWorkflowRepository, resolveQueueStorage } from "../../../../lib/workflow-runtime";
import { isQueueClaimableKind } from "@media-track/workflow";
import type { RetryRefusalReason } from "../../../../lib/activity-view";

/**
 * Manually retry a terminally FAILED acquisition (user action from the activity
 * page). Resets the run to immediately-claimable queued so the worker re-runs it.
 * Returns { status: "retried" | "not_retriable" }. When not_retriable, `reason`
 * distinguishes the causes so the UI can say something true:
 *  - "kind_not_retriable": the run's kind has no queue claimer (patrol runs), so
 *    requeueing it would strand it in `queued` forever and block the season. The
 *    user's actual remedy is to trigger a patrol, not to retry this run.
 *  - "not_failed": the run isn't in a failed state (already queued/running/done).
 *  - "discovery_unavailable": the drive or search source is not ready.
 */
export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  if (isDemoMode()) return Response.json({ error: "演示站只读" }, { status: 403 });
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415 });
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const body = (await request.json().catch(() => ({}))) as { runId?: unknown };
  const runId = typeof body.runId === "string" ? body.runId : null;
  if (!runId) {
    return NextResponse.json({ error: "runId required" }, { status: 400 });
  }
  const repository = getWorkflowRepository();
  const snapshot = await repository.getWorkflowRunSnapshot(runId, accountId);
  if (snapshot?.workflowRun.status === "failed" && isQueueClaimableKind(snapshot.workflowRun.kind)) {
    const storageId = snapshot.connectedStorageId;
    const workspace = await resolveQueueStorage(accountId, storageId, repository);
    const blocked = await checkQueueDiscovery(repository, accountId, workspace, storageId);
    if (blocked) return NextResponse.json({ status: "not_retriable", reason: "discovery_unavailable", message: blocked.message });
    const result = await repository.retryFailedWorkflowRun(runId, accountId);
    return NextResponse.json(result.status === "retried" ? result : { ...result, reason: "not_failed" });
  }
  // Status is checked FIRST: a patrol that is currently running was refused for
  // its status, not its kind, so claiming "巡检任务不能重试" would be the wrong
  // explanation. Only a run that IS failed and whose kind has no claimer gets the
  // kind-specific message. Unreadable run (cross-account / pruned) → the vague
  // one, which is also the right direction for not leaking existence.
  const reason: RetryRefusalReason =
    snapshot &&
    snapshot.workflowRun.status === "failed" &&
    !isQueueClaimableKind(snapshot.workflowRun.kind)
      ? "kind_not_retriable"
      : "not_failed";
  return NextResponse.json({ status: "not_retriable", reason });
}
