import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { isAttentionItemId } from "../../../../../lib/settings-attention";
import { dismissSettingsAttentionItem } from "../../../../../lib/settings-attention-server";
import { isSameOriginMutation } from "../../../../../lib/subtitle-api-auth";
import {
  requireAuthenticatedAccountId,
  UnauthenticatedAccountError,
} from "../../../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** Per-item dismiss. Body `{id}` — id allow-listed to the shapes the builder
 *  can emit so this endpoint can't grow arbitrary account_settings keys. */
export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403, headers: NO_STORE });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415, headers: NO_STORE });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403, headers: NO_STORE });
  }
  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ error: error.message }, { status: 401, headers: NO_STORE });
    }
    throw error;
  }
  const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
  const id = typeof body?.id === "string" ? body.id : null;
  if (!id || !isAttentionItemId(id)) {
    return NextResponse.json({ error: "无效的提醒 id" }, { status: 400, headers: NO_STORE });
  }
  await dismissSettingsAttentionItem(accountId, id);
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
