import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { MUSE_ATTACHMENT_MAX_BYTES } from "../../../../lib/muse/attachments-shared";
import { saveMuseAttachment } from "../../../../lib/muse/attachments-store";
import {
  BodyTooLargeError,
  isSameOriginMutation,
  readBoundedBodyBytes,
} from "../../../../lib/subtitle-api-auth";
import { getCurrentAccountId } from "../../../../lib/workflow-runtime";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const MAX_MULTIPART_BODY_BYTES = MUSE_ATTACHMENT_MAX_BYTES + 64 * 1024;

export async function POST(request: NextRequest) {
  await connection();

  if (!isSameOriginMutation(request)) {
    return NextResponse.json(
      { ok: false, error: "跨站写入请求已被拦截" },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  if (isDemoMode()) {
    return NextResponse.json(
      { ok: false, error: "演示站不支持上传附件" },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json(
      { ok: false, error: "请先登录" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("multipart/form-data")) {
    return NextResponse.json(
      { ok: false, error: "仅支持 multipart/form-data 上传附件" },
      { status: 415, headers: NO_STORE_HEADERS },
    );
  }

  let formData: FormData;
  try {
    const rawBody = await readBoundedBodyBytes(request, MAX_MULTIPART_BODY_BYTES);
    formData = await new Response(new Uint8Array(rawBody), {
      headers: { "content-type": contentType },
    }).formData();
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return NextResponse.json(
        { ok: false, error: "单个文件不能超过 5 MB" },
        { status: 413, headers: NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(
      { ok: false, error: "无效的表单上传数据" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const entries = [...formData.entries()];
  const fileEntries = formData.getAll("file");
  if (
    entries.length !== 1 ||
    fileEntries.length !== 1 ||
    !(fileEntries[0] instanceof File)
  ) {
    return NextResponse.json(
      { ok: false, error: "请提供单个有效附件文件（字段名 file）" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const file = fileEntries[0];
  if (file.size <= 0) {
    return NextResponse.json(
      { ok: false, error: "上传的文件为空" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }
  if (file.size > MUSE_ATTACHMENT_MAX_BYTES) {
    return NextResponse.json(
      { ok: false, error: "单个文件不能超过 5 MB" },
      { status: 413, headers: NO_STORE_HEADERS },
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const saved = await saveMuseAttachment({
    accountId,
    fileName: file.name,
    bytes,
  });

  if (!saved.ok) {
    return NextResponse.json(
      { ok: false, error: saved.error },
      { status: saved.status, headers: NO_STORE_HEADERS },
    );
  }

  return NextResponse.json(
    { ok: true, attachment: saved.descriptor },
    { status: 200, headers: NO_STORE_HEADERS },
  );
}
