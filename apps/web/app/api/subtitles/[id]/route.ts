import { connection, NextResponse, type NextRequest } from "next/server";
import {
  convertSubtitleToWebVtt,
  decodeSubtitleBytes,
  deleteLocalSubtitleFileAndRecord,
  getSubtitleFormatSpec,
  normalizeSubtitleScopeKey,
  parseSubtitleDefaultsMap,
  readLocalSubtitleFile,
  sanitizeAssForBrowser,
  subtitleDefaultsSettingKey,
} from "@media-track/workflow";
import { SUBTITLE_NO_STORE, requireSubtitleApiAuth } from "../../../../lib/subtitle-api-auth";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

const ALLOWED_FORMATS = new Set(["", "vtt", "ass"]);
const SUBTITLE_ID_RE = /^lsub_[a-f0-9]{16,64}$/i;
const SUBTITLE_TRANSFORM_ETAG_VERSION = "v2";
const subtitleDefaultsLocks = new Map<string, Promise<unknown>>();

async function serializeSubtitleDefaultsWrite<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = subtitleDefaultsLocks.get(lockKey) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  subtitleDefaultsLocks.set(lockKey, tail);
  try {
    return await run;
  } finally {
    if (subtitleDefaultsLocks.get(lockKey) === tail) {
      subtitleDefaultsLocks.delete(lockKey);
    }
  }
}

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

  // Read & validate backing file BEFORE honoring If-None-Match (304) so missing/removed
  // or oversized subtitle files always return 404 instead of stale 304 responses.
  const bytes = await readLocalSubtitleFile({ storageKey: record.storageKey });
  if (!bytes) {
    return NextResponse.json(
      { error: "字幕文件已丢失" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  const etag = `"${SUBTITLE_TRANSFORM_ETAG_VERSION}-${record.sha256}-${format || record.ext}"`;
  const commonHeaders = {
    ETag: etag,
    "Cache-Control": "private, max-age=300",
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
  };
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new NextResponse(null, {
      status: 304,
      headers: commonHeaders,
    });
  }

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
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("SUBTITLE_ASS_INVALID")) {
        return NextResponse.json(
          { error: "字幕文件损坏或格式不受支持，暂无法转换" },
          { status: 422, headers: SUBTITLE_NO_STORE },
        );
      }
      throw err;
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
  let body: BodyInit;
  if (spec?.isText && (record.ext === "ass" || record.ext === "ssa")) {
    body = Buffer.from(sanitizeAssForBrowser(decodeSubtitleBytes(bytes, record.fileName)), "utf8");
  } else if (spec?.isText) {
    body = Buffer.from(decodeSubtitleBytes(bytes, record.fileName), "utf8");
  } else {
    body = new Uint8Array(bytes);
  }

  return new NextResponse(body, {
    status: 200,
    headers: {
      ...commonHeaders,
      "Content-Type": contentType,
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    },
  });
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;

  const contentType = request.headers.get("content-type") ?? "";
  if (contentType && !contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json(
      { error: "请求必须使用 JSON 格式" },
      { status: 415, headers: SUBTITLE_NO_STORE },
    );
  }

  const { id } = await context.params;
  const trimmed = id?.trim() ?? "";
  if (!trimmed || !SUBTITLE_ID_RE.test(trimmed)) {
    return NextResponse.json(
      { error: "无效的字幕 ID" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  let isDefault = true;
  const rawBody = await request.text();
  if (rawBody.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return NextResponse.json(
        { error: "请求参数格式无效" },
        { status: 400, headers: SUBTITLE_NO_STORE },
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json(
        { error: "请求参数格式无效" },
        { status: 400, headers: SUBTITLE_NO_STORE },
      );
    }
    const rawIsDefault = (parsed as { isDefault?: unknown }).isDefault;
    if (rawIsDefault !== undefined) {
      if (typeof rawIsDefault !== "boolean") {
        return NextResponse.json(
          { error: "isDefault 必须为布尔值" },
          { status: 400, headers: SUBTITLE_NO_STORE },
        );
      }
      isDefault = rawIsDefault;
    }
  }

  const repository = getWorkflowRepository();
  if (
    typeof repository.getAccountSetting !== "function" ||
    typeof repository.setAccountSetting !== "function"
  ) {
    return NextResponse.json(
      { error: "当前存储不支持设置默认字幕" },
      { status: 501, headers: SUBTITLE_NO_STORE },
    );
  }
  const record = repository.getLocalSubtitleById
    ? await repository.getLocalSubtitleById({ accountId: auth.accountId, id: trimmed })
    : null;
  if (!record) {
    return NextResponse.json(
      { error: "字幕不存在" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  const settingKey = subtitleDefaultsSettingKey(record.mediaType, record.tmdbId);
  const lockKey = `${auth.accountId}::${settingKey}`;
  const updated = await serializeSubtitleDefaultsWrite(lockKey, async () => {
    const stillExists = repository.getLocalSubtitleById
      ? await repository.getLocalSubtitleById({ accountId: auth.accountId, id: trimmed })
      : null;
    if (!stillExists) {
      return false;
    }
    const currentRaw = await repository.getAccountSetting(auth.accountId, settingKey);
    const nextMap = parseSubtitleDefaultsMap(currentRaw);
    const scopeKey = normalizeSubtitleScopeKey(stillExists.seasonNumber, stillExists.episodeCode);
    if (isDefault) {
      nextMap[scopeKey] = stillExists.id;
    } else if (nextMap[scopeKey] === stillExists.id) {
      delete nextMap[scopeKey];
    }
    await repository.setAccountSetting(auth.accountId, settingKey, JSON.stringify(nextMap));
    return true;
  });

  if (!updated) {
    return NextResponse.json(
      { error: "字幕不存在" },
      { status: 404, headers: SUBTITLE_NO_STORE },
    );
  }

  return NextResponse.json(
    { ok: true, id: record.id, isDefault },
    { status: 200, headers: SUBTITLE_NO_STORE },
  );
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
  if (!trimmed || !SUBTITLE_ID_RE.test(trimmed)) {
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

  if (
    typeof repository.getAccountSetting === "function" &&
    typeof repository.setAccountSetting === "function"
  ) {
    const settingKey = subtitleDefaultsSettingKey(deleted.mediaType, deleted.tmdbId);
    const lockKey = `${auth.accountId}::${settingKey}`;
    await serializeSubtitleDefaultsWrite(lockKey, async () => {
      const nextMap = parseSubtitleDefaultsMap(
        await repository.getAccountSetting(auth.accountId, settingKey),
      );
      const scopeKey = normalizeSubtitleScopeKey(deleted.seasonNumber, deleted.episodeCode);
      if (nextMap[scopeKey] === deleted.id) {
        delete nextMap[scopeKey];
        await repository.setAccountSetting(auth.accountId, settingKey, JSON.stringify(nextMap));
      }
    });
  }

  return NextResponse.json({ ok: true, id: deleted.id }, { headers: SUBTITLE_NO_STORE });
}
