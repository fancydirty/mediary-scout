import { mediaSignal, mediaDenial, subtitleRoot } from "../../../../lib/sync/v2-access";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  CONNECTOR_SYNTHETIC_MAX_ID,
  CONNECTOR_SYNTHETIC_MIN_ID,
  SUBDL_SYNTHETIC_MIN_ID,
  SUBDL_SYNTHETIC_MAX_ID,
  XUNLEI_SYNTHETIC_MIN_ID,
  XUNLEI_SYNTHETIC_MAX_ID,
  createSubtitleProviderFromConfig,
  hasAnySubtitleSource,
  ingestAssrtSubtitlePackage,
  type SubtitleCandidateSource,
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
} from "../../../../lib/subtitle-api-auth";
import {
  getAccountScopedSettings,
  getAccountSubtitleConfig,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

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
  const denial = await mediaDenial(getWorkflowRepository());
  if (denial) return denial;

  const keyword = (request.nextUrl.searchParams.get("q") ?? "").trim();
  if (!keyword) {
    return NextResponse.json(
      { error: "请输入搜索关键词" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const subtitleCfg = await getAccountSubtitleConfig(getAccountScopedSettings(auth.accountId));
  if (!hasAnySubtitleSource(subtitleCfg)) {
    return NextResponse.json(
      { error: "当前所有字幕来源均已关闭，请前往「设置 → 网盘与片源」添加字幕连接器或配置其他字幕来源。" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const tmdbIdParam = parsePositiveInt(request.nextUrl.searchParams.get("tmdbId"));
  const mediaTypeParam = parseSubtitleMediaType(request.nextUrl.searchParams.get("mediaType"));
  const seasonParam = parseSeasonNumber(request.nextUrl.searchParams.get("seasonNumber"));
  const episodeParam = parsePositiveInt(request.nextUrl.searchParams.get("episodeNumber"));
  const provider = createSubtitleProviderFromConfig({
    ...subtitleCfg,
    ...(tmdbIdParam ? { tmdbId: tmdbIdParam } : {}),
    ...(mediaTypeParam ? { mediaType: mediaTypeParam } : {}),
    ...(seasonParam !== null ? { seasonNumber: seasonParam } : {}),
    ...(episodeParam ? { episodeNumber: episodeParam } : {}),
    signal: mediaSignal(getWorkflowRepository(), request.signal),
  });
  if (!provider) {
    return NextResponse.json({ candidates: [] }, { headers: SUBTITLE_NO_STORE });
  }
  let incomplete = false;
  const candidates = await provider.search(keyword, () => { incomplete = true; });
  return NextResponse.json({ candidates, ...(incomplete ? { warning: "有字幕来源未能完成查询。" } : {}) }, { headers: SUBTITLE_NO_STORE });
}

export async function POST(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;
  const denial = await mediaDenial(getWorkflowRepository());
  if (denial) return denial;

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
  if (!candidateId || !tmdbId || !mediaType) {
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
  const repository = getWorkflowRepository();
  const signal = mediaSignal(repository, request.signal);
  const subtitleCfg = await getAccountSubtitleConfig(getAccountScopedSettings(auth.accountId));
  const provider = createSubtitleProviderFromConfig({
    ...subtitleCfg, tmdbId, mediaType, signal,
    ...(seasonNumber !== null ? { seasonNumber } : {}),
    ...(episodeNumber !== null ? { episodeNumber } : {}),
  });
  if (!provider) {
    return NextResponse.json(
      { error: "当前所有字幕来源均已关闭，请前往「设置 → 网盘与片源」添加字幕连接器或配置其他字幕来源。" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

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
      sourceRef: `${source}:${source === "connector" ? candidateId : externalId ?? candidateId}`,
      refreshFiles: fetchFiles,
      ...(allowedSeasons ? { allowedSeasons } : {}),
      ...(seasonNumber !== null ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber } : {}),
      ...(targetEpisodeCode ? { targetEpisodeCode } : {}),
      ...(matchEpisodeCode ? { matchEpisodeCode } : {}),
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "导入字幕失败，请稍后重试" },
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
    subtitlesPayload = undefined;
  }
  return NextResponse.json(
    {
      ok: result.status === "succeeded",
      landedCount: result.landedCount,
      deduplicatedCount: result.deduplicatedCount,
      skippedCount: result.skippedCount,
      episodes: result.episodes,
      ...(result.warning ? { warning: result.warning } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(subtitlesPayload !== undefined ? { subtitles: subtitlesPayload } : {}),
    },
    { status: result.status === "succeeded" ? 200 : 422, headers: SUBTITLE_NO_STORE },
  );
}
