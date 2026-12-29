import { sha256Hex } from "@media-track/workflow/sync";
import { readSubtitleReceipt, withSubtitleReceipt } from "../../../lib/subtitle-receipt";
import { exactSubtitleTarget, subtitleCapabilities, subtitleError, subtitleTracks, trackedSubtitleTarget } from "../../../lib/subtitle-service";
import { SubtitleSessionQuotaError } from "../../../lib/subtitle-session";
import { managedFor, mediaSignal, subtitleRoot, wakeProgressSync } from "../../../lib/sync/v2-access";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  MAX_SUBTITLE_ARCHIVE_BYTES, MAX_VIRTUAL_EMBY_SUBTITLE_BYTES, sanitizeSubtitleFileName,
  ingestUploadedSubtitlePayload,
} from "@media-track/workflow";
import {
  BodyTooLargeError, delegatedSubtitleResponse, subtitleDenial, subtitleRequestFailure,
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
  const denial = await subtitleDenial(repository, request);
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

  const requestId = request.nextUrl.searchParams.get("requestId");
  if (requestId) return readSubtitleReceipt(repository, { accountId: auth.accountId, tmdbId, mediaType }, requestId);
  const capabilities = await subtitleCapabilities(repository, auth.accountId, mediaType);
  if (!capabilities.canSetLocalDefault) return subtitleError("restricted");
  const rows = await subtitleTracks(repository, { accountId: auth.accountId, tmdbId, mediaType }, capabilities, seasonNumber ?? undefined);
  if (signal?.aborted) return subtitleError("partition_changed");
  return NextResponse.json(
    { subtitles: rows.map(serializeLocalSubtitle), capabilities },
    { headers: SUBTITLE_NO_STORE },
  );
}

export async function POST(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;
  const repository = getWorkflowRepository();
  const denial = await subtitleDenial(repository, request);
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

  const capabilities = await subtitleCapabilities(repository, auth.accountId, mediaType);
  if (!capabilities.canUpload || signal?.aborted) return subtitleError("restricted");
  const service = managedFor(repository);
  const requestId = request.headers.get("X-Mediary-Subtitle-Request");
  const title = { accountId: auth.accountId, tmdbId, mediaType };
  const intent = { op: "upload", tmdbId, mediaType, seasonNumber, episodeCode: targetEpisodeCode ?? null,
    allowedSeasons: allowedSeasons ?? null, fileName: file.name, sha256: requestId ? await sha256Hex(data) : null };
  return withSubtitleReceipt(repository, title, requestId, intent, async () => {
    if (capabilities.uploadMode !== "local") {
      if (!service?.attached || !signal) return subtitleError("restricted");
      const target = exactSubtitleTarget(tmdbId, mediaType, seasonNumber, targetEpisodeCode ?? null);
      if (!target) return subtitleError("invalid_target");
      if (!await trackedSubtitleTarget(repository, auth.accountId, target)) return subtitleError("not_in_library");
      const name = sanitizeSubtitleFileName(file.name);
      if (!name || !/\.(srt|ass|ssa|vtt|sup|zip)$/i.test(name)) return subtitleError("invalid_file");
      if (!/\.zip$/i.test(name) && file.size > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES) return subtitleError("too_large");
      const scoped = requestId ? signal : mediaSignal(repository, request.signal);
      if (signal.aborted || scoped.aborted) return subtitleError("partition_changed");
      let fallbackReason: "offline" | "unsupported" | "timeout" | null = capabilities.uploadMode === "session"
        ? (capabilities.hostOnline ? "unsupported" : "offline")
        : null;
      if (capabilities.uploadMode === "host") {
        try {
          return await delegatedSubtitleResponse(repository, auth.accountId, { ...target, op: "upload", fileName: name, data,
            ...(requestId ? { requestId } : {}) }, scoped);
        } catch (error) {
          const code = subtitleRequestFailure(error);
          if (code !== "offline" && code !== "unsupported" && code !== "timeout") return subtitleError(code);
          fallbackReason = code;
        }
      }
      if (scoped.aborted || await subtitleDenial(repository, request)) return subtitleError("partition_changed");
      try {
        const saved = await service.subtitleSession.attach(repository, auth.accountId, target, name, data, scoped);
        if (scoped.aborted) return subtitleError("partition_changed");
        if (saved.status !== "succeeded") return subtitleError("invalid_file");
        const nextCapabilities = fallbackReason === "offline" || !capabilities.hostOnline
          ? { ...capabilities, availability: "offline" as const, lookupMode: "none" as const, uploadMode: "session" as const, hostOnline: false }
          : fallbackReason === "unsupported"
            ? {
                ...capabilities,
                uploadMode: "session" as const,
                hostSupportsInbox: false,
                ...(capabilities.lookupMode === "none" ? { availability: "unsupported" as const } : {}),
              }
            : { ...capabilities, uploadMode: "session" as const };
        const notice = fallbackReason === "offline" || !capabilities.hostOnline
          ? "主机暂未在线，已在这台设备挂载可用"
          : fallbackReason === "timeout"
            ? "主机响应超时，已在这台设备挂载可用"
            : "主机暂不支持接收上传，已在这台设备挂载可用";
        let subtitlesPayload: ReturnType<typeof serializeLocalSubtitle>[] | undefined;
        try {
          const rows = await subtitleTracks(repository, { accountId: auth.accountId, tmdbId, mediaType }, nextCapabilities);
          if (scoped.aborted) return subtitleError("partition_changed");
          subtitlesPayload = rows.map(serializeLocalSubtitle);
        } catch {
          if (scoped.aborted) return subtitleError("partition_changed");
          subtitlesPayload = undefined;
        }
        return NextResponse.json({ ok: true, scope: "session", selectedId: saved.savedSubtitles[0]?.id,
          capabilities: nextCapabilities,
          notice, landedCount: saved.landedCount, episodes: saved.episodes,
          skippedCount: saved.skippedCount, deduplicatedCount: saved.deduplicatedCount,
          ...("quotaExceeded" in saved && saved.quotaExceeded ? { warning: "部分字幕未导入：临时字幕已满，请先移除不用的字幕。" } : {}),
          ...(subtitlesPayload !== undefined ? { subtitles: subtitlesPayload } : {}) },
        { headers: SUBTITLE_NO_STORE });
      } catch (error) {
        if (scoped.aborted) return subtitleError("partition_changed");
        if (error instanceof SubtitleSessionQuotaError || (error instanceof Error && error.name === "SubtitleSessionQuotaError")) {
          return subtitleError("session_full");
        }
        return subtitleError("invalid_file");
      }
    }

    let result: Awaited<ReturnType<typeof ingestUploadedSubtitlePayload>>;
    try {
      result = await ingestUploadedSubtitlePayload({
        ...subtitleRoot(repository), repository, signal,
        accountId: auth.accountId,
        tmdbId,
        mediaType,
        fileName: file.name,
        data,
        ...(allowedSeasons ? { allowedSeasons } : {}),
        ...(seasonNumber !== null ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber } : {}),
        ...(targetEpisodeCode ? { targetEpisodeCode } : {}),
        requireTimedDialogue: true,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : "";
      if (rawMsg.startsWith("LOCAL_SUBTITLE_INVALID_CONTENT")) {
        return subtitleError("invalid_file");
      }
      return NextResponse.json(
        { error: rawMsg || "上传字幕失败" },
        { status: 422, headers: SUBTITLE_NO_STORE },
      );
    }

    if (signal?.aborted) return subtitleError("partition_changed");
    const autoSelect = result.savedSubtitles.length === 1 && (
      mediaType === "movie" ||
      (targetEpisodeCode !== undefined &&
        result.savedSubtitles[0]!.episodeCode === targetEpisodeCode &&
        (seasonNumber === null || result.savedSubtitles[0]!.seasonNumber === seasonNumber))
    );
    let shared = false;
    if (result.status === "succeeded") {
      if (autoSelect && service?.attached && service.role === "host") {
        shared = await service.preferSubtitle(result.savedSubtitles[0]!, true, service.signal).catch(() => false);
      }
      if (!shared) wakeProgressSync(repository, auth.accountId);
    }
    let subtitlesPayload: ReturnType<typeof serializeLocalSubtitle>[] | undefined;
    try {
      const allRows = await subtitleTracks(repository, { accountId: auth.accountId, tmdbId, mediaType }, capabilities);
      subtitlesPayload = allRows.map(serializeLocalSubtitle);
    } catch {
      // Keep the mutation result intact; omit subtitles so the UI doesn't overwrite existing rows with [].
      subtitlesPayload = undefined;
    }
    const friendlyError = result.error?.startsWith("LOCAL_SUBTITLE_INVALID_CONTENT")
      ? "这份字幕没有匹配的剧集或有效台词，请换一份。"
      : result.error;
    return NextResponse.json(
      {
        ok: result.status === "succeeded",
        ...(shared ? { scope: "cinema" } : {}),
        ...(autoSelect ? { selectedId: result.savedSubtitles[0]!.id } : {}),
        capabilities,
        landedCount: result.landedCount,
        deduplicatedCount: result.deduplicatedCount,
        skippedCount: result.skippedCount,
        episodes: result.episodes,
        ...(result.ambiguous ? { ambiguous: result.ambiguous } : {}),
        ...(result.unmatched ? { unmatched: result.unmatched } : {}),
        ...(result.warning ? { warning: result.warning } : {}),
        ...(result.error?.startsWith("LOCAL_SUBTITLE_INVALID_CONTENT") ? { code: "invalid_file" } : {}),
        ...(friendlyError ? { error: friendlyError } : {}),
        ...(subtitlesPayload !== undefined ? { subtitles: subtitlesPayload } : {}),
      },
      { status: result.status === "succeeded" ? 200 : 422, headers: SUBTITLE_NO_STORE },
    );
  });
}
