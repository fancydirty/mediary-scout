import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../../lib/demo-mode";
import {
  MUSE_ATTACHMENT_ID_RE,
  isMuseImageMediaType,
} from "../../../../../lib/muse/attachments-shared";
import {
  deleteMuseAttachment,
  readMuseAttachment,
} from "../../../../../lib/muse/attachments-store";
import { isSameOriginMutation } from "../../../../../lib/subtitle-api-auth";
import { getCurrentAccountId } from "../../../../../lib/workflow-runtime";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

function encodeRFC5987ValueChars(str: string): string {
  return encodeURIComponent(str).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  await connection();

  if (isDemoMode()) {
    return NextResponse.json(
      { error: "演示站不支持上传附件" },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json(
      { error: "请先登录" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const { id } = await context.params;
  const trimmedId = id?.trim() ?? "";
  if (!MUSE_ATTACHMENT_ID_RE.test(trimmedId)) {
    return NextResponse.json(
      { error: "附件不存在" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const loaded = await readMuseAttachment({ accountId, id: trimmedId });
  if (
    !loaded ||
    loaded.descriptor.kind !== "image" ||
    !isMuseImageMediaType(loaded.descriptor.mediaType)
  ) {
    return NextResponse.json(
      { error: "附件不存在" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const encodedFilename = encodeRFC5987ValueChars(loaded.descriptor.filename || "image");
  return new NextResponse(new Uint8Array(loaded.bytes), {
    status: 200,
    headers: {
      "Content-Type": loaded.descriptor.mediaType,
      "Content-Length": String(loaded.bytes.byteLength),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; sandbox",
      "Content-Disposition": `inline; filename*=UTF-8''${encodedFilename}`,
      "Cache-Control": "private, max-age=86400, immutable",
    },
  });
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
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

  const { id } = await context.params;
  const trimmedId = id?.trim() ?? "";
  if (!MUSE_ATTACHMENT_ID_RE.test(trimmedId)) {
    return NextResponse.json(
      { ok: false, error: "附件不存在" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const deleted = await deleteMuseAttachment({ accountId, id: trimmedId });
  if (!deleted) {
    return NextResponse.json(
      { ok: false, error: "附件不存在" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  return NextResponse.json(
    { ok: true, deletedId: trimmedId },
    { status: 200, headers: NO_STORE_HEADERS },
  );
}
