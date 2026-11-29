import { connection, NextResponse, type NextRequest } from "next/server";
import {
  MAX_SUBTITLE_ARCHIVE_BYTES,
  ingestUploadedSubtitlePayload,
} from "@media-track/workflow";
import {
  SUBTITLE_NO_STORE,
  parseAllowedSeasons,
  parsePositiveInt,
  parseSeasonNumber,
  parseSubtitleMediaType,
  requireSubtitleApiAuth,
  serializeLocalSubtitle,
} from "../../../lib/subtitle-api-auth";
import { getWorkflowRepository } from "../../../lib/workflow-runtime";

const MAX_UPLOAD_REQUEST_BYTES = MAX_SUBTITLE_ARCHIVE_BYTES + 1024 * 1024; // 26 MiB incl. multipart overhead

class UploadBodyTooLargeError extends Error {
  constructor() {
    super("Upload body exceeded limit");
    this.name = "UploadBodyTooLargeError";
  }
}

async function readBoundedBodyBytes(request: NextRequest, maxBytes: number): Promise<Uint8Array> {
  const declaredLen = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new UploadBodyTooLargeError();
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new UploadBodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function GET(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request);
  if (!auth.ok) return auth.response;

  const tmdbId = parsePositiveInt(request.nextUrl.searchParams.get("tmdbId"));
  const mediaType = parseSubtitleMediaType(request.nextUrl.searchParams.get("mediaType"));
  const seasonRaw = request.nextUrl.searchParams.get("seasonNumber");
  const seasonNumber = seasonRaw !== null && seasonRaw.trim() !== "" ? parseSeasonNumber(seasonRaw) : null;
  if (!tmdbId || !mediaType || (seasonRaw !== null && seasonRaw.trim() !== "" && seasonNumber === null)) {
    return NextResponse.json(
      { error: "缺少有效的 tmdbId、mediaType 或 seasonNumber" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const repository = getWorkflowRepository();
  const rows = repository.listLocalSubtitles
    ? await repository.listLocalSubtitles({
        accountId: auth.accountId,
        tmdbId,
        mediaType,
        ...(seasonNumber !== null ? { seasonNumber } : {}),
      })
    : [];
  return NextResponse.json(
    { subtitles: rows.map(serializeLocalSubtitle) },
    { headers: SUBTITLE_NO_STORE },
  );
}

export async function POST(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("multipart/form-data")) {
    return NextResponse.json(
      { error: "请使用 multipart/form-data 上传字幕文件" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  let formData: FormData;
  try {
    const rawBody = await readBoundedBodyBytes(request, MAX_UPLOAD_REQUEST_BYTES);
    formData = await new Response(new Uint8Array(rawBody), {
      headers: { "content-type": contentType },
    }).formData();
  } catch (err) {
    if (err instanceof UploadBodyTooLargeError) {
      return NextResponse.json(
        { error: "上传文件超过 25 MB 限制" },
        { status: 413, headers: SUBTITLE_NO_STORE },
      );
    }
    return NextResponse.json(
      { error: "无效的表单数据" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const tmdbId = parsePositiveInt(formData.get("tmdbId"));
  const mediaType = parseSubtitleMediaType(formData.get("mediaType"));
  const file = formData.get("file");
  if (!tmdbId || !mediaType || !(file instanceof File)) {
    return NextResponse.json(
      { error: "请提供有效的作品信息和字幕文件" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  if (file.size <= 0) {
    return NextResponse.json(
      { error: "字幕文件为空" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  if (file.size > MAX_SUBTITLE_ARCHIVE_BYTES) {
    return NextResponse.json(
      { error: "字幕文件超过 25 MB 限制" },
      { status: 413, headers: SUBTITLE_NO_STORE },
    );
  }

  const rawSeason = formData.get("seasonNumber");
  const seasonStr = typeof rawSeason === "string" ? rawSeason.trim() : "";
  const seasonNumber = seasonStr ? parseSeasonNumber(seasonStr) : null;
  if (seasonStr && seasonNumber === null) {
    return NextResponse.json(
      { error: "无效的 seasonNumber 参数" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  const allowedSeasonsParsed = parseAllowedSeasons(formData.get("allowedSeasons"));
  if (!allowedSeasonsParsed.ok) {
    return NextResponse.json(
      { error: "无效的 allowedSeasons 参数" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  const allowedSeasons = allowedSeasonsParsed.value;
  const rawEpisodeCode = String(formData.get("episodeCode") ?? "").trim();
  const targetEpisodeCode = rawEpisodeCode && rawEpisodeCode !== "auto" ? rawEpisodeCode : undefined;

  const data = Buffer.from(await file.arrayBuffer());
  const repository = getWorkflowRepository();

  try {
    const result = await ingestUploadedSubtitlePayload({
      repository,
      accountId: auth.accountId,
      tmdbId,
      mediaType,
      fileName: file.name,
      data,
      ...(allowedSeasons ? { allowedSeasons } : {}),
      ...(seasonNumber !== null ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber } : {}),
      ...(targetEpisodeCode ? { targetEpisodeCode } : {}),
    });

    const allRows = repository.listLocalSubtitles
      ? await repository.listLocalSubtitles({ accountId: auth.accountId, tmdbId, mediaType })
      : [];
    return NextResponse.json(
      {
        ok: result.status === "succeeded",
        landedCount: result.landedCount,
        deduplicatedCount: result.deduplicatedCount,
        skippedCount: result.skippedCount,
        episodes: result.episodes,
        ...(result.error ? { error: result.error } : {}),
        subtitles: allRows.map(serializeLocalSubtitle),
      },
      { status: result.status === "succeeded" ? 200 : 422, headers: SUBTITLE_NO_STORE },
    );
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "上传字幕失败" },
      { status: 422, headers: SUBTITLE_NO_STORE },
    );
  }
}
