import { connection, NextResponse, type NextRequest } from "next/server";
import { deleteLocalSubtitleFileAndRecord } from "@media-track/workflow";
import { SUBTITLE_NO_STORE, requireSubtitleApiAuth } from "../../../../lib/subtitle-api-auth";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const trimmed = id?.trim() ?? "";
  if (!trimmed || !/^lsub_[a-f0-9]{16,64}$/i.test(trimmed)) {
    return NextResponse.json(
      { error: "无效的字幕 ID" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const repository = getWorkflowRepository();
  const deleted = await deleteLocalSubtitleFileAndRecord({
    repository,
    accountId: auth.accountId,
    id: trimmed,
  });
  if (!deleted) {
    return NextResponse.json(
      { error: "字幕不存在或已被删除" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }
  return NextResponse.json({ ok: true, id: deleted.id }, { headers: SUBTITLE_NO_STORE });
}
