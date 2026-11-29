import { connection, NextResponse, type NextRequest } from "next/server";
import {
  convertSubtitleToWebVtt,
  decodeSubtitleBytes,
  deleteLocalSubtitleFileAndRecord,
  getSubtitleFormatSpec,
  readLocalSubtitleFile,
  sanitizeAssForBrowser,
} from "@media-track/workflow";
import { SUBTITLE_NO_STORE, requireSubtitleApiAuth } from "../../../../lib/subtitle-api-auth";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

const ALLOWED_FORMATS = new Set(["", "vtt", "ass"]);

function matchesIfNoneMatch(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const normalizedTarget = etag.replace(/^W\//i, "");
  return trimmed.split(",").some((candidate) => {
    const token = candidate.trim().replace(/^W\//i, "");
    return token === normalizedTarget;
  });
}

function safeAsciiFilename(raw: string, ext: string): string {
  const cleaned = raw.replace(/[\r\n"\\]/g, "_").trim();
  return cleaned || `subtitle.${ext}`;
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { allowBearerRead: true });
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const trimmed = id?.trim() ?? "";
  if (!trimmed || !/^lsub_[a-f0-9]{16,64}$/i.test(trimmed)) {
    return NextResponse.json(
      { error: "无效的字幕 ID" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const format = (request.nextUrl.searchParams.get("format") ?? "").trim().toLowerCase();
  if (!ALLOWED_FORMATS.has(format)) {
    return NextResponse.json(
      { error: "不支持的字幕输出格式" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const repository = getWorkflowRepository();
  const record = repository.getLocalSubtitleById
    ? await repository.getLocalSubtitleById({ accountId: auth.accountId, id: trimmed })
    : null;
  if (!record) {
    return NextResponse.json(
      { error: "字幕不存在" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  const etag = `"${record.sha256}-${format || record.ext}"`;
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": "private, max-age=300",
        "Content-Security-Policy": "sandbox",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const bytes = await readLocalSubtitleFile({ storageKey: record.storageKey });
  if (!bytes) {
    return NextResponse.json(
      { error: "字幕文件已丢失" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  const commonHeaders = {
    ETag: etag,
    "Cache-Control": "private, max-age=300",
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
  };

  if (format === "vtt") {
    if (record.ext === "sup") {
      return NextResponse.json(
        { error: "图像字幕（PGS/SUP）暂不支持网页渲染，请使用外部或桌面播放器" },
        { status: 415, headers: SUBTITLE_NO_STORE },
      );
    }
    const text = decodeSubtitleBytes(bytes, record.fileName);
    let vtt: string;
    try {
      vtt = convertSubtitleToWebVtt(text, record.ext);
    } catch {
      return NextResponse.json(
        { error: "字幕文件损坏或格式不受支持，暂无法转换" },
        { status: 422, headers: SUBTITLE_NO_STORE },
      );
    }
    return new NextResponse(vtt, {
      status: 200,
      headers: {
        ...commonHeaders,
        "Content-Type": "text/vtt; charset=utf-8",
      },
    });
  }

  if (format === "ass") {
    if (record.ext !== "ass" && record.ext !== "ssa") {
      return NextResponse.json(
        { error: "该字幕不是 ASS/SSA 特效字幕格式" },
        { status: 415, headers: SUBTITLE_NO_STORE },
      );
    }
    const text = decodeSubtitleBytes(bytes, record.fileName);
    const sanitized = sanitizeAssForBrowser(text);
    return new NextResponse(sanitized, {
      status: 200,
      headers: {
        ...commonHeaders,
        "Content-Type": "text/x-ssa; charset=utf-8",
      },
    });
  }

  const spec = getSubtitleFormatSpec(`sub.${record.ext}`);
  const contentType = spec?.contentType ?? "application/octet-stream";
  const fileName = safeAsciiFilename(record.fileName, record.ext);
  const body =
    spec?.isText && (record.ext === "ass" || record.ext === "ssa")
      ? Buffer.from(sanitizeAssForBrowser(decodeSubtitleBytes(bytes, record.fileName)), "utf8")
      : spec?.isText
        ? Buffer.from(decodeSubtitleBytes(bytes, record.fileName), "utf8")
        : new Uint8Array(bytes);

  return new NextResponse(body, {
    status: 200,
    headers: {
      ...commonHeaders,
      "Content-Type": contentType,
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    },
  });
}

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
