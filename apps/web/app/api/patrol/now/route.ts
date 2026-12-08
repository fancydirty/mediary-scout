import { connection, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { requestManualPatrol } from "../../../../lib/manual-patrol";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { getPatrolStatus, requireAuthenticatedAccountId, UnauthenticatedAccountError } from "../../../../lib/workflow-runtime";

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return Response.json({ success: false, message: "跨站写入请求已被拦截" }, { status: 403 });
  }
  if (isDemoMode()) {
    return Response.json({ success: false, message: "演示站只读" }, { status: 403 });
  }
  const { body, status } = await requestManualPatrol();
  return Response.json(body, { status });
}

/** Settings follows the last-sweep timestamp without waiting on the POST. */
export async function GET() {
  await connection();
  if (isDemoMode()) return Response.json({ error: "演示站只读" }, { status: 403 });
  try {
    await requireAuthenticatedAccountId();
    if (!(await resolveCurrentIsOwner())) return Response.json({ error: "仅站点所有者可以查看巡检状态" }, { status: 403 });
    return Response.json(await getPatrolStatus(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) return Response.json({ error: error.message }, { status: 401 });
    console.error("[patrol-now] could not read sweep status:", error);
    return Response.json({ error: "暂时无法读取巡检状态" }, { status: 500 });
  }
}
