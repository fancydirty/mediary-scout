import { canEditCueMemory, CUE_READ_ONLY } from "../../../../lib/cue/memory-scope";
import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { editWorkspaceFromUser, loadCueWorkspace, defaultWorkspace } from "../../../../lib/cue/cue-workspace";

const json = (data: unknown, status = 200) =>
  NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
const fields = {
  path: z.string().min(1).max(64),
  readToken: z
    .string()
    .regex(/^[\da-f]{16}$/)
    .optional(),
};
const Save = z.union([
  z
    .object({
      ...fields,
      op: z.enum(["create", "write"]).optional(),
      content: z.string().min(1).max(8000),
      title: z.string().max(80).optional(),
      subtitle: z.string().max(100).optional(),
    })
    .strict(),
  z.object({ ...fields, locked: z.boolean() }).strict(),
]);
async function account(request?: NextRequest) {
  await connection();
  if (request && (!isSameOriginMutation(request) || isDemoMode()))
    return json({ error: "禁止跨站写入或修改演示工作区" }, 403);
  if (
    request?.method === "PUT" &&
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
  )
    return json({ error: "请求必须使用 JSON 格式" }, 415);
  // Do not resolve cookies (which can initialize a signing secret) on public demo GETs.
  if (isDemoMode()) return DEFAULT_ACCOUNT_ID;
  const id = await getCurrentAccountId();
  if (!id || id === "acct_unauthenticated") return json({ error: "请先登录" }, 401);
  if (request && !await canEditCueMemory(getWorkflowRepository(), id)) return json({ error: CUE_READ_ONLY }, 403);
  return id;
}
function reply(r: Awaited<ReturnType<typeof editWorkspaceFromUser>>) {
  return r.ok
    ? json(r)
    : json(
        { ...r, error: r.reason },
        ["stale_token", "locked", "file_limit", "already_exists"].includes(r.reason)
          ? 409
          : r.reason === "not_found"
            ? 404
            : 400,
      );
}
export async function GET() {
  const id = await account();
  return typeof id === "string" ? json({ files: await loadCueWorkspace(getWorkflowRepository(), id) }) : id;
}
export async function PUT(request: NextRequest) {
  const id = await account(request);
  if (typeof id !== "string") return id;
  const input = Save.safeParse(await request.json().catch(() => null));
  if (!input.success) return json({ error: "文件参数格式无效" }, 400);
  const value = input.data;
  return reply(
    await editWorkspaceFromUser(getWorkflowRepository(), id, {
      ...value,
      op: "locked" in value ? "lock" : (value.op ?? "write"),
    }),
  );
}
export async function DELETE(request: NextRequest) {
  const id = await account(request);
  if (typeof id !== "string") return id;
  const path = request.nextUrl.searchParams.get("path") ?? "";
  const rawToken = request.nextUrl.searchParams.get("readToken");
  if (rawToken !== null && !/^[\da-f]{16}$/.test(rawToken)) {
    return json({ error: "文件版本令牌格式无效" }, 400);
  }
  const builtin = defaultWorkspace().some((f) => f.path === path);
  return reply(
    await editWorkspaceFromUser(getWorkflowRepository(), id, {
      path,
      op: builtin ? "reset" : "delete",
      ...(rawToken ? { readToken: rawToken } : {}),
    }),
  );
}
