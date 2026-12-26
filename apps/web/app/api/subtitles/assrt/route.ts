import {
  exactSubtitleTarget, localSubtitleConfig, searchSubtitleSources, subtitleCapabilities, subtitleError, subtitleTracks,
} from "../../../../lib/subtitle-service";
import { mediaSignal, subtitleRoot, wakeProgressSync } from "../../../../lib/sync/v2-access";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  CONNECTOR_SYNTHETIC_MAX_ID,
  CONNECTOR_SYNTHETIC_MIN_ID,
  SUBDL_SYNTHETIC_MIN_ID,
  SUBDL_SYNTHETIC_MAX_ID,
  XUNLEI_SYNTHETIC_MIN_ID,
  XUNLEI_SYNTHETIC_MAX_ID,
  createSubtitleProviderFromConfig,
  ingestAssrtSubtitlePackage,
  type SubtitleCandidateSource,
} from "@media-track/workflow";
import {
  BodyTooLargeError, delegatedSubtitleResponse, isSameOriginMutation, subtitleDenial, subtitleRequestFailure,
  SUBTITLE_NO_STORE,
  parseAllowedSeasons,
  parsePositiveInt,
  parseSeasonNumber,
  parseSubtitleMediaType,
  readBoundedBodyBytes,
  requireSubtitleApiAuth,
  serializeLocalSubtitle,
} from "../../../../lib/subtitle-api-auth";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

const MAX_ASSRT_JSON_BODY_BYTES = 64 * 1024;

function parseCandidateSource(raw: unknown): SubtitleCandidateSource | null {
  if (raw === undefined || raw === null || raw === "") return "assrt";
  if (raw === "subdl" || raw === "assrt" || raw === "xunlei" || raw === "connector") return raw;
  return null;
}

export async function GET(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request);
  if (!auth.ok) return auth.response;
  const repository = getWorkflowRepository();
  const denial = await subtitleDenial(repository, request);
  if (denial) return denial;
  const signal = mediaSignal(repository, request.signal);
  const params = request.nextUrl.searchParams;
  const keyword = (params.get("q") ?? "").trim();
  if (!keyword) return subtitleError("empty_query");
  if (keyword.length > 200 || /[\x00-\x1f\x7f]/.test(keyword)) return subtitleError("invalid_query");
  const tmdbId = parsePositiveInt(params.get("tmdbId"));
  const mediaType = parseSubtitleMediaType(params.get("mediaType"));
  const seasonNumber = parseSeasonNumber(params.get("seasonNumber"));
  const episodeNumber = parsePositiveInt(params.get("episodeNumber"));
  const capabilities = await subtitleCapabilities(repository, auth.accountId, mediaType ?? "movie");
  if (signal.aborted) return subtitleError("partition_changed");
  if (capabilities.availability !== "ready") return subtitleError(capabilities.availability);
  if (capabilities.lookupMode === "host") {
    if (!isSameOriginMutation(request)) return subtitleError("restricted");
    const target = tmdbId && mediaType && exactSubtitleTarget(tmdbId, mediaType, seasonNumber, episodeNumber);
    if (!target || (params.has("seasonNumber") && seasonNumber === null) ||
        (params.has("episodeNumber") && !episodeNumber) || (params.has("episodeCode") && params.get("episodeCode") !== target.episodeCode)) {
      return subtitleError("invalid_target");
    }
    try {
      return await delegatedSubtitleResponse(repository, auth.accountId, { ...target, op: "search", query: keyword }, signal);
    } catch (error) { return subtitleError(subtitleRequestFailure(error)); }
  }
  if (!capabilities.canConfigureSources) return subtitleError("restricted");
  const cfg = await localSubtitleConfig(repository, auth.accountId);
  let candidates: Awaited<ReturnType<typeof searchSubtitleSources>>["candidates"];
  let issue: Awaited<ReturnType<typeof searchSubtitleSources>>["issue"];
  try {
    ({ candidates, issue } = await searchSubtitleSources({
      ...cfg, ...(tmdbId ? { tmdbId } : {}), ...(mediaType ? { mediaType } : {}),
      ...(seasonNumber !== null ? { seasonNumber } : {}), ...(episodeNumber ? { episodeNumber } : {}),
    }, keyword, signal));
  } catch (error) {
    if (signal.aborted) return subtitleError("partition_changed");
    const code = subtitleRequestFailure(error);
    return subtitleError(code === "unavailable" ? "source_failed" : code);
  }
  if (signal.aborted) return subtitleError("partition_changed");
  if (issue && !candidates.length) return subtitleError(issue);
  return NextResponse.json({ candidates, capabilities, ...(issue ? { warning: "部分字幕来源未能完成查询。" } : {}) },
    { headers: SUBTITLE_NO_STORE });
}

export async function POST(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;
  const repository = getWorkflowRepository();
  const denial = await subtitleDenial(repository, request);
  if (denial) return denial;
  const signal = mediaSignal(repository, request.signal);

  let body: Record<string, unknown>;
  try {
    const rawBody = await readBoundedBodyBytes(request, MAX_ASSRT_JSON_BODY_BYTES);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid body");
    }
    body = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return NextResponse.json(
        { error: "请求体过大" },
        { status: 413, headers: SUBTITLE_NO_STORE },
      );
    }
    return NextResponse.json(
      { error: "无效的 JSON 请求体" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const candidateId = parsePositiveInt(body["candidateId"]);
  const tmdbId = parsePositiveInt(body["tmdbId"]);
  const mediaType = parseSubtitleMediaType(body["mediaType"]);
  if (!tmdbId || !mediaType) return subtitleError("invalid_target");
  const capabilities = await subtitleCapabilities(repository, auth.accountId, mediaType);
  if (signal.aborted) return subtitleError("partition_changed");
  if (capabilities.availability !== "ready") return subtitleError(capabilities.availability);
  if (capabilities.lookupMode === "host") {
    const season = parseSeasonNumber(body.seasonNumber);
    const target = exactSubtitleTarget(tmdbId, mediaType, season, typeof body.episodeCode === "string" ? body.episodeCode : null);
    if (!target || (body.seasonNumber !== undefined && season === null) ||
        (body.episodeCode !== undefined && body.episodeCode !== target.episodeCode) || typeof body.ref !== "string" || !/^[\w-]{43}$/.test(body.ref) ||
        Object.keys(body).some(k => !["tmdbId", "mediaType", "seasonNumber", "episodeCode", "ref"].includes(k))) {
      return subtitleError("invalid_target");
    }
    try {
      return await delegatedSubtitleResponse(repository, auth.accountId, { ...target, op: "import", ref: body.ref }, signal);
    } catch (error) { return subtitleError(subtitleRequestFailure(error)); }
  }
  if (!capabilities.canConfigureSources) return subtitleError("restricted");
  if (!candidateId) {
    return NextResponse.json(
      { error: "缺少有效的 candidateId、tmdbId 或 mediaType" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const source = parseCandidateSource(body["source"]);
  const idSource = candidateId >= CONNECTOR_SYNTHETIC_MIN_ID && candidateId <= CONNECTOR_SYNTHETIC_MAX_ID ? "connector"
    : candidateId >= SUBDL_SYNTHETIC_MIN_ID && candidateId <= SUBDL_SYNTHETIC_MAX_ID ? "subdl"
    : candidateId >= XUNLEI_SYNTHETIC_MIN_ID && candidateId <= XUNLEI_SYNTHETIC_MAX_ID ? "xunlei" : "assrt";
  if (source !== idSource) {
    return NextResponse.json(
      { error: "字幕候选与来源不匹配（支持 connector / xunlei / assrt / subdl）" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  const externalId =
    typeof body["externalId"] === "string" && body["externalId"].trim()
      ? body["externalId"].trim().slice(0, source === "connector" ? 4140 : 512)
      : undefined;
  const filenameHint =
    typeof body["filenameHint"] === "string" && body["filenameHint"].trim()
      ? body["filenameHint"].trim().slice(0, 200)
      : undefined;
  if ((source === "subdl" || source === "xunlei" || source === "connector") && !externalId) {
    return NextResponse.json(
      { error: "缺少有效的字幕候选 externalId" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const rawSeason = body["seasonNumber"];
  const hasSeason = rawSeason !== undefined && rawSeason !== null && String(rawSeason).trim() !== "";
  const seasonNumber = hasSeason ? parseSeasonNumber(rawSeason) : null;
  if (hasSeason && seasonNumber === null) {
    return NextResponse.json(
      { error: "无效的 seasonNumber 参数" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  const allowedSeasonsParsed = parseAllowedSeasons(body["allowedSeasons"]);
  if (!allowedSeasonsParsed.ok) {
    return NextResponse.json(
      { error: "无效的 allowedSeasons 参数" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  const allowedSeasons = allowedSeasonsParsed.value;
  const rawEpisodeCode = typeof body["episodeCode"] === "string" ? body["episodeCode"].trim() : "";
  const targetEpisodeCode = rawEpisodeCode && rawEpisodeCode !== "auto" ? rawEpisodeCode : undefined;
  const matchEpisodeCode = typeof body["matchEpisodeCode"] === "string" ? body["matchEpisodeCode"] : undefined;
  if (body["matchEpisodeCode"] !== undefined) {
    const match = /^S(\d{2,})E(\d{2,})$/.exec(matchEpisodeCode ?? "");
    if (!match || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) < 1 || Number(match[1]) !== seasonNumber ||
        mediaType === "movie" || targetEpisodeCode) {
      return NextResponse.json({ error: "无效的字幕目标集" }, { status:400, headers:SUBTITLE_NO_STORE });
    }
  }
  const episodeNumber = parsePositiveInt(body["episodeNumber"] ?? /^S\d+E(\d+)$/i.exec(matchEpisodeCode ?? rawEpisodeCode)?.[1]);
  const subtitleCfg = await localSubtitleConfig(repository, auth.accountId);
  const provider = createSubtitleProviderFromConfig({
    ...subtitleCfg, tmdbId, mediaType, signal,
    ...(seasonNumber !== null ? { seasonNumber } : {}),
    ...(episodeNumber !== null ? { episodeNumber } : {}),
  });
  if (!provider) return subtitleError("unconfigured");

  let result: Awaited<ReturnType<typeof ingestAssrtSubtitlePackage>>;
  try {
    const fetchFiles = () =>
      provider.detailByCandidate({
        id: candidateId,
        source,
        ...(externalId ? { externalId } : {}),
        ...(filenameHint ? { filenameHint } : {}),
      });
    const files = await fetchFiles();
    if (signal.aborted) {
      return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: SUBTITLE_NO_STORE });
    }
    if (files.length === 0) {
      return NextResponse.json(
        { ok: false, error: "该字幕包详情为空或暂时不可用，请换一个候选。" },
        { status: 422, headers: SUBTITLE_NO_STORE },
      );
    }

    result = await ingestAssrtSubtitlePackage({
      ...subtitleRoot(repository), repository,
      signal,
      accountId: auth.accountId,
      tmdbId,
      mediaType,
      candidateId,
      files,
      source,
      sourceRef: `${source}:${candidateId}`,
      refreshFiles: fetchFiles,
      ...(allowedSeasons ? { allowedSeasons } : {}),
      ...(seasonNumber !== null ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber } : {}),
      ...(targetEpisodeCode ? { targetEpisodeCode } : {}),
      ...(matchEpisodeCode ? { matchEpisodeCode } : {}),
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : "";
    if (rawMsg.startsWith("LOCAL_SUBTITLE_INVALID_CONTENT")) {
      return subtitleError("invalid_file");
    }
    return NextResponse.json(
      { ok: false, error: rawMsg || "导入字幕失败，请稍后重试" },
      { status: 422, headers: SUBTITLE_NO_STORE },
    );
  }

  if (signal.aborted) return subtitleError("partition_changed");
  if (result.status === "succeeded") wakeProgressSync(repository, auth.accountId);
  let subtitlesPayload: ReturnType<typeof serializeLocalSubtitle>[] | undefined;
  try {
    const allRows = await subtitleTracks(repository, { accountId: auth.accountId, tmdbId, mediaType }, capabilities);
    subtitlesPayload = allRows.map(serializeLocalSubtitle);
  } catch {
    subtitlesPayload = undefined;
  }
  const friendlyError = result.error?.startsWith("LOCAL_SUBTITLE_INVALID_CONTENT")
    ? "这份字幕没有匹配的剧集或有效台词，请换一份。"
    : result.error;
  return NextResponse.json(
    {
      ok: result.status === "succeeded",
      ...(result.savedSubtitles.length === 1 ? { selectedId: result.savedSubtitles[0]!.id } : {}),
      capabilities,
      landedCount: result.landedCount,
      deduplicatedCount: result.deduplicatedCount,
      skippedCount: result.skippedCount,
      episodes: result.episodes,
      ...(result.warning ? { warning: result.warning } : {}),
      ...(result.error?.startsWith("LOCAL_SUBTITLE_INVALID_CONTENT") ? { code: "invalid_file" } : {}),
      ...(friendlyError ? { error: friendlyError } : {}),
      ...(subtitlesPayload !== undefined ? { subtitles: subtitlesPayload } : {}),
    },
    { status: result.status === "succeeded" ? 200 : 422, headers: SUBTITLE_NO_STORE },
  );
}
