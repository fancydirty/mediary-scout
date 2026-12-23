import { managedFor, mediaDenial, subtitleRoot } from "../../../lib/sync/v2-access";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  MAX_SUBTITLE_ARCHIVE_BYTES,
  ingestUploadedSubtitlePayload,
} from "@media-track/workflow";
import {
  BodyTooLargeError,
  SUBTITLE_NO_STORE,
  parseAllowedSeasons,
  parsePositiveInt,
  parseSeasonNumber,
  parseSubtitleMediaType,
  readBoundedBodyBytes,
  requireSubtitleApiAuth,
  serializeLocalSubtitle,
} from "../../../lib/subtitle-api-auth";
import { getWorkflowRepository } from "../../../lib/workflow-runtime";

const MAX_UPLOAD_REQUEST_BYTES = MAX_SUBTITLE_ARCHIVE_BYTES + 1024 * 1024; // 26 MiB incl. multipart overhead

export async function GET(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request);
  if (!auth.ok) return auth.response;
  const repository = getWorkflowRepository();
  const denial = await mediaDenial(repository);
  if (denial) return denial;
  const signal = managedFor(repository)?.signal;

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
  const repository = getWorkflowRepository();
  const denial = await mediaDenial(repository);
  if (denial) return denial;
  const signal = managedFor(repository)?.signal;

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
    if (err instanceof BodyTooLargeError) {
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
  if (signal?.aborted) {
    return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: SUBTITLE_NO_STORE });
  }

  let result: Awaited<ReturnType<typeof ingestUploadedSubtitlePayload>>;
  try {
    result = await ingestUploadedSubtitlePayload({
      ...subtitleRoot(repository), repository,
      accountId: auth.accountId,
      tmdbId,
      mediaType,
      fileName: file.name,
      data,
      ...(allowedSeasons ? { allowedSeasons } : {}),
      ...(seasonNumber !== null ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber } : {}),
      ...(targetEpisodeCode ? { targetEpisodeCode } : {}),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "上传字幕失败" },
      { status: 422, headers: SUBTITLE_NO_STORE },
    );
  }

  let subtitlesPayload: ReturnType<typeof serializeLocalSubtitle>[] | undefined;
  try {
    const allRows = repository.listLocalSubtitles
      ? await repository.listLocalSubtitles({ accountId: auth.accountId, tmdbId, mediaType })
      : [];
    subtitlesPayload = allRows.map(serializeLocalSubtitle);
  } catch {
    // Keep the mutation result intact; omit subtitles so the UI doesn't overwrite existing rows with [].
    subtitlesPayload = undefined;
  }
  return NextResponse.json(
    {
      ok: result.status === "succeeded",
      landedCount: result.landedCount,
      deduplicatedCount: result.deduplicatedCount,
      skippedCount: result.skippedCount,
      episodes: result.episodes,
      ...(result.ambiguous ? { ambiguous: result.ambiguous } : {}),
      ...(result.unmatched ? { unmatched: result.unmatched } : {}),
      ...(result.warning ? { warning: result.warning } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(subtitlesPayload !== undefined ? { subtitles: subtitlesPayload } : {}),
    },
    { status: result.status === "succeeded" ? 200 : 422, headers: SUBTITLE_NO_STORE },
  );
}
