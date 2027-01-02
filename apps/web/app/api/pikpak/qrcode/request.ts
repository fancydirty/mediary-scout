import { connection, NextResponse, type NextRequest } from "next/server";
import { BodyTooLargeError, readBoundedBodyBytes } from "../../../../lib/bounded-body";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/request-origin";
import { requireAuthenticatedAccountId, UnauthenticatedAccountError } from "../../../../lib/workflow-runtime";

export function reply(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function loginRequest(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) return reply({ ok: false, error: "跨站写入请求已被拦截" }, 403);
  if (isDemoMode()) return reply({ ok: false, error: "演示站只读" }, 403);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return reply({ ok: false, error: "请求必须使用 JSON 格式" }, 415);
  }
  let accountId: string;
  try { accountId = await requireAuthenticatedAccountId(); }
  catch (error) {
    if (error instanceof UnauthenticatedAccountError) return reply({ ok: false, error: "请先登录。" }, 401);
    throw error;
  }
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(await readBoundedBodyBytes(request, 16_384)));
    if (body && typeof body === "object" && !Array.isArray(body)) return { accountId, body: body as Record<string, unknown> };
  } catch (error) {
    if (error instanceof BodyTooLargeError) return reply({ ok: false, error: "请求过长" }, 413);
  }
  return reply({ ok: false, error: "请求格式不正确。" }, 400);
}
