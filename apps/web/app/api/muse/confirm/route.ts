import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  MuseActionInputSchema,
  executeMuseAction,
} from "../../../../lib/muse/execute-action";
import {
  getActiveWorkspaceScope,
  getCurrentAccountId,
} from "../../../../lib/workflow-runtime";

const MuseConfirmRequestSchema = MuseActionInputSchema.extend({
  toolCallId: z.string().max(120).optional(),
});

export type MuseConfirmActionInput = z.infer<typeof MuseConfirmRequestSchema>;

/**
 * Backward-compatible explicit confirmation endpoint delegating to the shared
 * idempotent `executeMuseAction` executor (new Muse turns use AI SDK v6 native
 * `needsApproval: true` tools directly inside `POST /api/muse/chat`).
 */
export async function POST(request: NextRequest) {
  await connection();
  if (isDemoMode()) {
    return NextResponse.json(
      {
        ok: true,
        demo: true,
        message: "当前是演示模式，已模拟确认该操作；自部署后会立即连接你的网盘执行。",
      },
      { status: 200 },
    );
  }

  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = MuseConfirmRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: "确认操作参数无效" }, { status: 400 });
  }

  const { toolCallId, ...actionInput } = parsed.data;
  const scope = await getActiveWorkspaceScope(actionInput.storageId);
  const result = await executeMuseAction({
    input: actionInput,
    accountId,
    scope,
    toolCallId,
  });

  if (!result.ok && result.httpStatus >= 400) {
    return NextResponse.json(
      { ok: false, status: result.status, error: result.message, message: result.message },
      { status: result.httpStatus },
    );
  }

  return NextResponse.json(
    {
      ok: result.ok,
      status: result.status,
      message: result.message,
      ...(result.landedCount !== undefined ? { landedCount: result.landedCount } : {}),
      ...(result.deduplicated ? { deduplicated: true } : {}),
    },
    { status: result.httpStatus },
  );
}
