import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { formatUtcDay } from "../../../../lib/diagnostics/pulse-schema";
import { buildSanitizedSupportBundle } from "../../../../lib/diagnostics/support-bundle";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import {
  getWorkflowRepository,
  requireAuthenticatedAccountId,
  UnauthenticatedAccountError,
} from "../../../../lib/workflow-runtime";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export async function GET(request: NextRequest): Promise<Response> {
  await connection();
  if (isDemoMode()) {
    return NextResponse.json(
      { error: "演示模式下不支持导出诊断报告。" },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId(request.headers);
  } catch (err) {
    if (err instanceof UnauthenticatedAccountError) {
      return NextResponse.json(
        { error: err.message },
        { status: 401, headers: NO_STORE_HEADERS },
      );
    }
    throw err;
  }

  if (!(await resolveCurrentIsOwner())) {
    return NextResponse.json(
      { error: "仅站主可导出本机诊断报告。" },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  const now = new Date();
  const bundle = await buildSanitizedSupportBundle({
    repo: getWorkflowRepository(),
    accountId,
    now,
  });
  const filename = `mediary-diagnostics-${formatUtcDay(now)}.json`;

  return new Response(JSON.stringify(bundle, null, 2) + "\n", {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      ...NO_STORE_HEADERS,
    },
  });
}
