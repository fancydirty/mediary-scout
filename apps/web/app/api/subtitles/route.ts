import { connection, NextResponse, type NextRequest } from "next/server";
import {
  MAX_SUBTITLE_ARCHIVE_BYTES,
  ingestUploadedSubtitlePayload,
} from "@media-track/workflow";
import {
  SUBTITLE_NO_STORE,
  parseAllowedSeasons,
  parsePositiveInt,
  parseSubtitleMediaType,
  requireSubtitleApiAuth,
  serializeLocalSubtitle,
} from "../../../lib/subtitle-api-auth";
import { getWorkflowRepository } from "../../../lib/workflow-runtime";

const MAX_UPLOAD_REQUEST_BYTES = MAX_SUBTITLE_ARCHIVE_BYTES + 1024 * 1024; // 26 MiB incl. multipart overhead

export async function GET(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request);
  if (!auth.ok) return auth.response;

  const tmdbId = parsePositiveInt(request.nextUrl.searchParams.get("tmdbId"));
  const mediaType = parseSubtitleMediaType(request.nextUrl.searchParams.get("mediaType"));
  const seasonRaw = request.nextUrl.searchParams.get("seasonNumber");
  const seasonNumber = seasonRaw ? parsePositiveInt(seasonRaw) : null;
  if (!tmdbId || !mediaType) {
    return NextResponse.json(
      { error: "缺少有效的 tmdbId 或 mediaType" },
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

  const declaredLen = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > MAX_UPLOAD_REQUEST_BYTES) {
    return NextResponse.json(
      { error: "上传文件超过 25 MB 限制" },
      { status: 413, headers: SUBTITLE_NO_STORE },
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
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

  const seasonNumber = parsePositiveInt(formData.get("seasonNumber"));
  const allowedSeasons = parseAllowedSeasons(formData.get("allowedSeasons"));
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
