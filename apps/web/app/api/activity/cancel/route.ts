import { isDemoMode } from "../../../../lib/demo-mode";
import { connection, NextResponse, type NextRequest } from "next/server";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../lib/workflow-runtime";

/**
 * Cancel a still-QUEUED run (user action from the activity page). An acquisition goes
 * with the tracking it created, so the title also leaves the library. A replace_request
 * (a user's message) only drops this attempt: the library stays, and its messages go
 * back to waiting for the next patrol (not urgent, so the queue does not pick them right
 * back up). Returns { status: "cancelled" | "not_cancellable" } — not_cancellable when
 * the worker already claimed it (the UI then refreshes to show it running).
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
  if (runId?.startsWith("remote:")) return NextResponse.json({ error: "远端任务仅供查看" }, { status: 403 });
  if (!runId) {
    return NextResponse.json({ error: "runId required" }, { status: 400 });
  }
  const result = await getWorkflowRepository().cancelQueuedWorkflowRun(runId, accountId);
  return NextResponse.json(result);
}
